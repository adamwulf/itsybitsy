# itsybitsy (ib) — Behavioral Specification

**Sandbox contract (2026-09-08, clarified):** kernel sandboxing defaults to true for repository agents and per-repository coordinators. Agent-type Markdown accepts `sandbox: true` / `sandbox: false` or an object with boolean `enabled`, `rawAllow`, and `domains`. The most specific explicit enablement wins across `_all`, applicable `_non_coordinator`, and the parent-first inheritance chain; omission inherits, and only final resolution defaults true. Enabled mode runs the agent under itsybitsy's `sandbox-exec` profile and egress proxy, using the resolved path configuration as the coarse kernel boundary while hooks enforce agent-type tool permissions and fine-grained path rules. Explicit false omits only itsybitsy's kernel wrapper, proxy, and kernel-denial collector, restoring the pre-sandbox launch behavior; the hooks remain authoritative for every tool allow/deny decision and must never hand an approval prompt to the user. Codex/Fugu always use `-a never`, with `-s danger-full-access` under our kernel wrapper. When it is off they use no `-s`; inline `-c` flags define and select the native `itsybitsy_agent` permission profile instead, which extends `:workspace` and adds a write grant for the worktree's exact Git admin dir so `git commit` works (§18; this supersedes the earlier explicit `-s workspace-write`). Agy always uses `--dangerously-skip-permissions --mode=accept-edits` in both modes, with fail-closed hooks retained. Claude enabled mode adds `--dangerously-skip-permissions`; disabled mode emits neither that flag nor `--permission-mode`. In both modes Claude's PreToolUse hook returns explicit allow/deny before native permission resolution, with `permissions.deny` checked first, so allowed calls do not prompt and denied or unlisted calls are rejected. Spawn freezes policy, resume preserves it, and `ib sandbox refresh` applies changed type settings in either direction. Enabled launches fail closed. The global `@system` coordinator remains unsandboxed. See [the type guide](docs/agent-types/README.md) and [sandbox specification](SPEC-SANDBOX.md).

This document is the definitive behavioral specification for itsybitsy, a multi-agent orchestration system for Claude Code. It uses tmux sessions, git worktrees, and a hook system to manage isolated, concurrent Claude agents.

**Annotations used in this document:**

- **[^callout]** — Marks an intentional divergence between the bash reference implementation and the TypeScript reimplementation. The description explains what differs and why.
- **[^needs review]** — Marks a claim that could not be fully verified against the source, or where the correct behavior is ambiguous and needs a decision.

---

## 1. Agent Lifecycle

### 1.1 Agent Creation

**Worktree caller fast path (2026-09-09):** An existing agent Git worktree in
an OS-account-registered repository is identified from its agent metadata
without inspecting process ancestry. Validate the canonical worktree path,
matching metadata ID, Git administration directory, and worktree backlink
before skipping process inspection. Other callers retain the ancestry checks.
On macOS, `src/process-table.ts` reads PID, parent PID, start time and the
kernel process name with `sysctl`. It reads command arguments separately for
processes it can inspect. Dashboard classification and the unregistered Claude
launch-pane fallback recognize a process by either its kernel name or the
basename of argv[0]. The native system Codex name check uses the kernel name.
Shared-checkout attribution checks the recorded PID against the caller's
ancestry and verifies its start time. Command strings escape control
characters and preserve printable Unicode paths. Other platforms use the same
readers with their existing `ps` lookups, including absolute `/bin/ps` for
caller identity. When Seatbelt denies resolving the parent repo root itself,
`ib new-agent` can use an exact account registry match or verify a registered
alias by directory identity. It still requires matching worktree metadata and
reciprocal Git pointers. When the CLI recovers a registered root after a
`realpath` denial, a conflicting launch directory hint fails verification.
A sandboxed spawn from an apparent worktree whose proof fails requires
verified process ancestry. Shared checkouts and scratch directories retain
the existing session fallback. CLI spawn attribution includes worktree PIDs
when the caller has changed directories.
Every resolved agent still passes the same
`metaCanSpawnChildren` gate. Codex's native sandbox stays enabled when the
itsybitsy wrapper is disabled (the `itsybitsy_agent` permission profile, §18.4);
no escalation or hook execution bypass is used.
Such callers still spawn through the watchdog. The spawn broker accepts an
explicitly disabled sandbox with a genuinely absent seal, but rejects existing
seal mismatches, corrupt records and read errors; normal caller permission
gates remain in force (SPEC-SANDBOX §4C.6).

When a new agent is created (`ib new-agent "prompt"`):

1. **Validate inputs**: A prompt is required. If `--manager` is specified, the manager must exist and must not be a leaf agent (an agent whose type has `canSpawnChildren: false`). Leaf agents cannot manage sub-agents. If `--type` is specified, the type must exist as a `.md` file in `~/.itsybitsy/agent-types/`.

1a0. **Caller spawn permission gate**: Independently of the `--manager` *target* check above, the spawn is gated on the *caller* — the agent whose worktree contains the CWD (`opts._cwd` if provided, else `process.cwd()`; matched against `/.itsybitsy/agents/<id>/repo`). If that agent is not permitted to spawn children, the spawn is rejected regardless of which `--manager` is named. "Permitted to spawn children" is decided by `metaCanSpawnChildren`, the single predicate that BOTH this CLI caller gate and the intercept-task hook's Task/Agent/TaskCreate gate call, so a leaf agent is blocked identically on either path: a per-agent `canSpawnChildren` boolean override wins outright; otherwise the `system-coordinator` type and any agent-type whose `canSpawnChildren` is true may spawn, an unknown/broken type may not (fail-closed on both paths), and legacy agents fall back to the `worker` boolean. This closes the hole where a leaf agent (worker) bypassed its no-spawn restriction by running `ib new-agent --manager <other-manager>` directly via Bash — a path the intercept-task hook (which only sees the `Task`/`Agent`/`TaskCreate` tools) never observes. The one deliberate divergence is `@system`: `metaCanSpawnChildren` reports it *can* spawn (via `ib new-agent --repo`), but the Task/Agent hook denies it with a specific "use `ib new-agent --repo`" message as a pre-check, because Task is the wrong mechanism for the system coordinator, not a permission denial. A shared-checkout caller is identified by its recorded CLI PID and start time in the current process ancestry. A caller without an agent record has no caller meta. In the implementation this gate executes *before* the step-1 `--manager` resolution and leaf-check, so an unpermitted caller is rejected with the caller error even when `--manager` is missing or names a nonexistent/invalid agent (it does not first surface a "manager not found"). Note this gate is about the *caller's* permission only; whether the *named* `--manager` may parent children is the separate step-1 target check, which still uses its own narrower `worker`-based leaf test (it inspects a different agent — the prospective parent — whose stored `worker` flag reliably reflects its type).

**`--model` is a user-only override.** Independently of whether the caller may spawn at all, an agent (even a spawn-permitted manager or coordinator) may **not** pin a spawned child's model — the child's model must come from the agent-type layers / config precedence chain (§2 item 3), never a caller-supplied override. Only a human running `ib new-agent` from the CLI (or the TUI new-agent dialog) may set `--model`. Enforcement covers every spawn vector: (1) the agent-path hook (`checkIbCommandAccess`) denies any Bash `ib new-agent … --model …` (and the `ib new` alias) for every agent — the detection is quote/heredoc aware so a prompt body containing the literal text `--model` is not mistaken for the flag; (2) the intercept-task hook (`processTaskIntercept`, `src/hooks/intercept-task.ts`) denies the native `Task`/`Agent` tool's `model` argument when the caller is a resolved agent (the native-spawn equivalent of `--model`); (3) `newAgent()` (`src/ib-commands.ts`) is the defense-in-depth backstop shared by both — when the resolved caller context is a verified agent and `opts.model` is set, the spawn is refused (a human / primary-Claude caller resolves to null and is unrestricted). The backstop runs after the caller spawn-permission gate, so a manager supplying a model is refused specifically for the model override rather than the spawn permission.

1a. **Spawner worktree cleanliness**: The spawner's CWD (`opts._cwd` if provided by the intercept-task hook, else `process.cwd()`) must have an empty `git status --porcelain`. If non-empty, the spawn is rejected before any side effects (no agent directory created, no worktree allocated, no tmux session started). Skipped when the CWD is not a git working tree (e.g. system coordinator home, raw temp dir) — `git rev-parse --is-inside-work-tree` must exit 0 AND print `true` for the check to fire. Also skipped (falls open) when `git status --porcelain` itself exits non-zero, since a transient git failure shouldn't block spawning. The rationale differs by spawn mode: for worktree spawns, the new sub-agent's worktree forks from HEAD and would silently miss the spawner's pending edits; for supported Claude `--no-worktree` spawns (item 3a), the sub-agent runs in the spawner's own CWD and its edits would interleave with the spawner's pending edits, producing incoherent diffs. The error message names both `uncommitted changes` and `untracked files`, suggests `commit` / `.gitignore` / `remove` as remediations, and includes the raw porcelain output for the user to triage.

2. **Auto-detect manager**: For an ordinary child in the caller’s own repo, the resolved agent becomes its manager unless `--manager` is given. An identified agent may omit `--spawned-by` or supply its own ID. The CLI derives the spawner’s repo from the caller record. Repo coordinators retain the stable `@<coordinator-id>` spawner (§12.2.3) and the verified system pane uses `@system`. A human can still supply explicit spawn attribution.

3. **Configuration**: Config is loaded from `~/.itsybitsy/config.json` (user-wide). The agent type is resolved by: `--type` flag > default `"manager"`. The type definition is loaded from `~/.itsybitsy/agent-types/<name>.md` — the `.md` file on disk is the sole source of truth (no hardcoded fallback). On first run, `~/.itsybitsy/agent-types/` is auto-populated with embedded default templates (see §2.7). The model is determined by a most-specific-wins precedence chain across the agent-type layer files (same layer set and gating as the permissions merge, §2.3): `--model` flag > `<type>.md` `model` > `_non_coordinator.md` `model` (non-coordinator agents only) > `_all.md` `model` > config `model` (non-coordinator agents only) > `"opus"` (default). The agent-type layers all override the user's config `model`; config `model` is the final fallback before `"opus"` for non-coordinator agents only. Coordinators deliberately skip config `model` — the coordinator agent-type file is authoritative for coordinators, since otherwise the user's global `model` setting would clobber the coordinator agent-type. A blank `model:` value in any layer (parsed to `undefined`) is skipped, so a more-specific file declaring `model:` with no value does NOT clobber a real model set by a less-specific file. The reasoning-effort level (`--effort <level>` for Claude, `model_reasoning_effort` for codex) is resolved by the identical chain and gating: `--effort` flag > `<type>.md` `effort` > `_non_coordinator.md` `effort` (non-coordinator agents only) > `_all.md` `effort` > config `effort` (non-coordinator agents only) > `"xhigh"` (default). Valid levels are `low|medium|high|xhigh|max`; codex has no `xhigh`/`max`, so those two collapse to codex's `high` (see §18). A blank `effort:` is skipped the same way a blank `model:` is.

3a. **CLI/worktree compatibility.** Ordinary agents may use `--no-worktree` with Claude. The repo coordinator uses the main checkout with Claude, Codex, or LM Studio (§12.2.3). Creation, resume, and rehire reject unsupported combinations before changing persistent state.

4. **Max agents check**: The number of active agents (directories with `meta.json` in `.itsybitsy/agents/`) must not exceed the `maxAgents` config value (default: 10).

5. **Generate agent ID**: Either `--name NAME` or `agent-<8 random hex chars>` (e.g., `agent-a1b2c3d4`).

6. **Tmux session naming**: The tmux session name is `itsybitsy-<repo-id>-<agent-id>`, where `<repo-id>` is an 8-character hex identifier stored in `.itsybitsy/repo-id`. This prevents session collisions across different repositories.

7. **Git worktree setup** (default, unless `--no-worktree`):
   - Branch name: `agent/<agent-id>`
   - Base ref: If the agent has a manager, branch from `agent/<manager-id>`. Otherwise, branch from `HEAD`.
   - Command: `git -C <root-repo> worktree add <agent-dir>/repo -b <branch-name> <base-ref>`

8. **Settings**: `<agent-dir>/repo/.claude/settings.local.json` is written with permissions merged from four sources (see §2.3 for full details):
   - Base allow list from `<repo>/.claude/settings.json` (deny entries NOT inherited)
   - Hardcoded mandatory permissions (ib commands, git operations, Claude Code tools)
   - Layer-file permissions from `~/.itsybitsy/agent-types/_all.md` (all agents) and `~/.itsybitsy/agent-types/_non_coordinator.md` (non-coordinator agents only)
   - Type-defined permissions from `~/.itsybitsy/agent-types/<type>.md` frontmatter
   - Hook definitions: path-check, stop, permission-denied, session-start, and optionally intercept-task (for agents with `canSpawnChildren: true`)
   - The agent ID placeholder `__AGENT_ID__` is replaced with the actual ID after writing
   - For a Claude agent with `worktree: false` (a coordinator or regular `--no-worktree` agent), the generated file instead lives at `<agent-dir>/.claude/settings.local.json` and is passed explicitly with `--settings`; the itsybitsy hook reads this exact file as the agent policy. This isolates itsybitsy's generated settings without changing setting sources: normal user/project settings still load and may further restrict behavior, preserving pre-sandbox customization, while their files remain byte-for-byte unchanged.

9. **Write meta.json** to `<agent-dir>/meta.json` (see §5.2 for fields). Includes `queue_key` (the fully qualified queue identity selected before allocating the agent directory, §4.1.1), `agentType` (the resolved type name), `agentIcon` (the type's icon character, if defined), `paths` (the resolved, repo-anchored `allowRead`/`allowWrite`/`deny` lists from the union of the type's `paths:` frontmatter — see §2.2 and §6.1), and `sandbox` (the resolved kernel-sandbox policy).

10. **Write prompt.txt** with the full prompt including any completion instructions, custom prompts, and the user's task.

11. **Write start.sh**: A bash script that:
    - Exports `GIT_EDITOR=true` and `GIT_SEQUENCE_EDITOR=false` (the shared `AGENT_LAUNCH_HEADER` in `src/runtime-names.ts`, so every Claude, Codex and agy `start.sh` and `resume.sh` carries it). Nobody can drive an interactive editor in an agent's pane, and a git command that opened one (vim by default) hung the agent's shell. `true` is a no-op editor. It is the value Claude Code already forces in its own Bash tool, after the inherited environment, so this export brings Codex agents to the same behavior as Claude agents. A command that needs a new message fails, and the agent passes `-m`/`-F`: `git commit` without `-m` gives "Aborting commit due to empty commit message", and `git tag -a` gives "no tag message?". A command that reuses a message keeps it: `git commit --amend`, `git rebase --continue` and `git merge --continue`. Git strips its `# Conflicts:` comment lines, because an editor ran. `GIT_SEQUENCE_EDITOR=false` makes `git rebase -i` fail instead of running its todo list unedited; Claude Code does not set it, so it reaches Claude agents too. `GIT_EDITOR` outranks `core.editor`, `VISUAL` and `EDITOR`. agy sets its own `GIT_EDITOR=false` for the commands it runs, so on agy those commands fail with git's "Please supply the message using either -m or -F option" instead, `--amend` and `--continue` included. `VISUAL` and `EDITOR` are left alone. The system coordinator has no `start.sh`, so it gets neither export. It is a Claude session, so Claude Code's `GIT_EDITOR=true` still applies there. Without `GIT_SEQUENCE_EDITOR=false`, though, `git rebase -i` in the coordinator runs its todo list unedited and succeeds instead of failing.
    - Clears `CLAUDECODE` and `CLAUDE_CODE_ENTRYPOINT` env vars (allows nesting)
    - When kernel sandboxing is enabled and the denial-collector switch is on (it is; see **Logging** in §6.1), attaches the launch to the shared per-user collector outside Seatbelt (`ib sandbox-collector attach`), which registers the launch's profile tag, and confirms readiness before the wrapper runs. Disabled mode omits these itsybitsy components and restores the pre-sandbox launch path; tool authorization remains hook-driven and prompt-free. Global `@system` remains deferred.
    - Starts `claude --session-id <uuid> <args> "$(cat prompt.txt)"` in background
    - Captures the Claude PID into `meta.json`
    - Runs `exit-check.sh` after Claude exits

12. **Write exit-check.sh**: Interactive script (for manual agent inspection) that checks for uncommitted changes and unpushed commits after the agent session ends.

12a. **Worktree hooks.** On isolated-worktree launches (including resume and rehire), the launcher runs `~/.itsybitsy/hooks/worktree.sh`, then `<main-checkout>/.itsybitsy/hooks/worktree.sh`, when present. Each runs in the new tmux pane under Bash with the worktree root as cwd. The launcher appends the full stdout and stderr of each hook to `agent.log`, along with stderr from worktree-hook setup commands in the pane. The CLI, interactive trust-prompt handling and watchdog startup wait for setup. A failed hook returns a launch error and preserves the stopped agent and its log. Shared-checkout launches skip these scripts.
Kernel-enabled hooks use the launch proxy and denial collector. Their filesystem writes are restricted to the worktree, a private `TMPDIR`, and `/dev/null`. The CLI retains its normal filesystem permissions.

13. **Start tmux session**: `tmux new-session -d -x 60 -s <session-name> -c <work-path> <start.sh>`

14. **Auto-accept workspace trust**: A background process polls tmux output for the startup permission prompts (workspace trust, external CLAUDE.md imports, new MCP server(s)) and sends the **prompt-specific accept sequence** to answer them. Since Claude Code 2.1.259 rebuilt these on a shared confirmation component whose cursor defaults to the *cancel* option ("No, exit" for trust — a bare Enter would QUIT Claude), the sequence is not always a bare Enter: `Down,Enter` for trust and external imports, `Up,Up,Enter` for a single new MCP server, `N Downs,Enter` for the multi-MCP "Enable selected" checklist, and a bare `Enter` for the pre-2.1.259 layouts (see `classifyClaudeStartupPrompt` in `src/coordinator.ts`, shared by the coordinator poll, the per-agent watchdog, and the resume/new-agent helpers). Generic tool/Bash prompts are never auto-accepted. Before each send the CURRENT VISIBLE pane (`-S 0 -E -`, no scrollback) is re-captured and re-classified so a navigation sequence is keyed to the live prompt, never a stale one lingering in history; the coordinator serializes this under the outbox delivery lock and the watchdog under `runSessionExclusive`. Runs up to 5 attempts with 4-second waits between each.

15. **Auto-spawn watchdog**: Launch `ib watchdog <id>` in the background for every agent. Output goes to `<agent-dir>/watchdog.log`. Spawn succeeds after the watchdog for this launch publishes readiness (§8.5).

16. **Output**: The agent ID is printed to stdout immediately after tmux session creation.

17. **Prompt summary generation**: After the watchdog is spawned, `generatePromptSummary()` is called in the background (fire-and-forget) to produce a short human-readable summary of the agent's task. This does not block the creation flow. See §8.9 for details.

### 1.2 Agent States

Agents can be in one of 7 states:

| State | Description |
|-------|-------------|
| `creating` | Agent was created less than 6 seconds ago — derived from `created_epoch` at read time |
| `running` | Agent is actively working — default state after creation grace period |
| `waiting` | Agent is idle, signaled `WAITING` as its last line |
| `complete` | Agent finished its task, signaled `I HAVE COMPLETED THE GOAL` as its last line |
| `compacting` | Context window compaction in progress — detected from tmux output at read time |
| `rate_limited` | Hit API rate limits — detected from tmux output at read time |
| `stopped` | Tmux session does not exist, or agent is archived — detected at read time |

**States stored in meta.json**: Only `running`, `waiting`, and `complete` are written to the `state` field in `meta.json`. The other states (`creating`, `compacting`, `rate_limited`, `stopped`) are derived at read time from timestamps, tmux session existence, or tmux output.

**`unknown` state removed**: The old `unknown` state (no patterns matched) is eliminated. In the new model, if the stop hook cannot determine a clear state from `last_assistant_message`, it nudges the agent and keeps the state as `running`.

### 1.3 Deterministic State Detection

State detection is deterministic — the stop hook writes authoritative state to `meta.json`, and consumers read it. Tmux output parsing is only used for two transient display states (`compacting`, `rate_limited`) and for `stopped` detection.

**State resolution order** (checked top-to-bottom by consumers like `ib list`, `ib watch`, `detectAgentStates()`):

1. **Archived agents** → `stopped` (no further checks).

2. **No tmux session** → `stopped`, unless `created_epoch` is less than 6 seconds ago → `creating`. The 6-second grace period (`CREATING_GRACE_PERIOD_MS`) is purely time-derived from `created_epoch` in meta.json — not written as a state value. Two different branches reach this step, and the evidence rule differs because only one of them has anything to observe:
   - **meta.json carries no `tmux_session` at all** — the spawn has not reached the tmux step, or never will. There is no session name to probe, so the observation rules below do not apply and this resolves in a SINGLE pass. The spawn log decides first: a `[spawn]` start line within `SPAWN_IN_PROGRESS_WINDOW_MS` with no terminator → `creating` (worktree setup on a large repo runs well past the 6-second grace); otherwise the grace period decides, and a destructive pass may reap on that one observation.
   - **meta.json names a session that is not live** — here **"no tmux session" means an AFFIRMATIVE absence**, not a failed probe, and on a destructive watcher pass it means two temporally distinct ones — see the **Observation safety invariant** below, which governs this branch. A failure to observe never satisfies it.

3. **Tmux session exists — check transient overrides** (tmux output parsing, minimal):
   - If "Compacting conversation" appears in the last 10 logical lines of tmux output (after trailing blanks are stripped) → `compacting`
   - If `rate_limit_error`, "usage limit reached", "hit your limit", or "/upgrade to increase your usage limit" appears in the last 12 logical lines (after trailing blanks are stripped), or one of those lines is Claude Code's named limit banner ("You've hit your weekly limit · resets 7am": the whole line, indented at most 2 spaces, with an optional `⎿`, `⏺` or `●` marker) with no later prompt, response or running turn below it (the last `❯` line is the input box and does not count, even with a draft in it) → `rate_limited`
   - A Gemini (`agy`) pane resolves to `rate_limited` when its last response is `⚠ Individual quota reached. Please upgrade your subscription to increase your limits.`, optionally followed by `Resets in <duration>.`, then `Error ID: <id>` immediately above the idle input box. The snapshot parser reports the printed countdown. While the screen is present, the watchdog skips reminders about that agent and pauses its manager/spawner reminder schedule when its manager shows the warning. Accepted status notices stay queued while their Gemini subject or recipient shows the warning. A fresh pane check permits normal delivery when the screen clears. The dashboard retains its signed-off fast path when the stored state is complete.
   - If the tmux tail shows a top-level `API Error:` refusal in the last 15 logical lines (after trailing blanks are stripped), it is a **TERMINAL** state the watchdog never retries: a Usage-Policy (AUP) violation (`Claude Code is unable to respond` + a Usage Policy or `…/legal/aup` reference) → `api_terms`; a model input-safety rejection (`<model>'s safeguards flagged this message` + an AUP reference — e.g. Fable's, often a probabilistic false positive whose remediation is to edit the message or switch models, NOT retry) → `api_safeguard` (model-agnostic — the model name is not hardcoded). A recovery-eligible transient Claude `API Error:` instead (idle timeout / 5xx / connection error / "temporarily limiting requests") → `api_error`, which the watchdog auto-retries with backoff (§8.5). Codex retry exhaustion (`■ exceeded retry limit, last status: 429 Too Many Requests`) or model capacity (`■ Selected model is at capacity. Please try a different model.`), with a Codex status footer and no newer activity, also resolves to `api_error` from the existing terminal capture, even without a Stop hook (§18.9). Automatic retry is Claude-only; Codex/Fugu detection is display-only. Both terminal refusals are checked BEFORE `api_error` so a refusal is never misclassified as recoverable.
   - If stored `meta.state === "waiting"` AND tmux shows a live background task (§8.5.1): a Claude footer marker in the last 8 logical lines (after trailing blanks are stripped), or the Gemini task section below the latest input box (§19.7) → `running`. Scoped strictly to `waiting` — we do NOT override `complete` (intentional sign-off) or `running` (already correct). See §8.5.1.

4. **Read `state` from meta.json** → return the stored value (`running`, `waiting`, or `complete`). If `state` field is absent (legacy agent or freshly created agent before first stop hook fires): if `created_epoch` is less than 6 seconds ago → `creating`; otherwise → `running`.

**Observation safety invariant**: Failure to observe tmux is `unknown`, never evidence of `stopped`. A non-zero or failed `capture-pane` preserves the authoritative stored state and writes a bounded `[tmux-observation]` diagnostic containing truncated stderr or the spawn error; changed failure details and a new failure episode after recovery are logged independently. Recovery is scoped to the observation that failed: seeing the session live re-arms only the session-liveness (`has-session`) diagnostics, while the pane diagnostics (`capture-pane`, `list-panes`) re-arm only on a successful pane read. A session that is listed live but whose pane cannot be read is observed live on every poll, so re-arming pane diagnostics on liveness would re-log the identical failure every tick and rotate away the very history the interval protects. A cached session-list miss must be checked with an exact `tmux has-session` probe; permission, socket/server-visibility, and unexpected failures remain `unknown`. Destructive watcher passes require two temporally distinct affirmative missing-session probes before reaping; overlapping calls in one polling window count once. One-shot lifecycle commands may act on one affirmative exact-session miss because their process-local counter cannot survive into another pass. A live or unknown has-session probe RESULT resets the pending-miss count; a pending miss is itself reported as `unknown` WITHOUT resetting the count, or the count could never reach two and reaping would never happen. Immediately before teardown, cleanup takes the same cross-process lifecycle lock used to claim resume/merge operations and write transient state, then re-reads current PID/session/generation/operation metadata while holding exclusion through every signal and `tmux kill-session`. Unavailable or changed metadata, an operation marker, or failure to acquire that lock aborts cleanup. A stopped agent whose cleanup pass had nothing to act on — lock held, metadata unchanged, no operation marker, not vetoed, no signal sent or withheld for a live PID, no session kill attempted — is memoized in-process for that generation (session, `claude_pid`, `claude_pid_epoch`, `created_epoch`, and whether the pass signals `claude_pid`) and for the watchdog PID + epoch it read from transient state. Later watcher passes skip cleanup outright — no lock, no re-reads, no process-start probe — until one of those changes or the session is observed alive again (the same points that re-arm the husk kill-session memo). The watchdog identity is compared against the transient state detection already read on that pass, so a watchdog started after the memo misses it and is reaped at no extra I/O; the branch with no `tmux_session` reads no transient and needs none, because a per-agent watchdog will not start without one. A pass that attempted a kill-session does not memoize; the next pass, which the kill-session memo keeps from retrying it, does. The generation signal is `created_epoch`: a recreated agent can land on the same session name and the same PID/PID-epoch pair, so comparing only those three lets an observation taken against the previous generation tear down the new one. That final read bypasses the meta.json mtime cache — the cache already re-parses on any changed mtime, and bypassing it only at this seam (not in the shared read path) also covers a rewrite landing inside the filesystem's timestamp granularity. A failed tmux teardown logs its bounded stderr/spawn error and exit code; a teardown against a session that is already gone is the expected no-op and is classified as such, not as a failure.

**Lifecycle-lock reclamation**: The cross-process lifecycle lock is reclaimable in exactly two shapes, and both require the generation to be past the stale threshold: one whose body names an owner that is affirmatively gone, and one whose body is definitively not a record at all and so names no owner to check (see the bodyless paragraph below, where mtime is the only age evidence available). Reclaiming one lock generation is serialized by an exclusive, generation-keyed claim, so two contenders can never both remove the same generation — re-reading the owner token immediately before removing it narrows that race but does not close it, and the loser of the narrowed race removes the *successor* lock, leaving two processes believing they hold it. The lock file and the claim file are BOTH published atomically — a fully-written staging file linked into place, never an exclusive create followed by a write — so neither is ever observable half-written. That staging write does not create parent directories: acquiring under a removed agents tree fails rather than resurrecting it, the same as the exclusive create it replaced. An exclusive create publishes a zero-byte file, and a process killed in that window would leave a lock naming no owner: unreclaimable (reclamation cannot check a holder it cannot name) and never deleted by anything, wedging the agent permanently. A claim is never unlinked to take it over; a claim is stepped over by claiming the next slot only when its reclaimer is affirmatively gone AND the claim itself is past the stale threshold, so a reclaimer that dies mid-steal cannot wedge the lock. Both conditions are required so that neither a wrong liveness verdict nor age alone can take another process's claim: a claim is held for microseconds in the normal path, so anything old enough to step over is crash debris. Claims are dated by their recorded `created_at_ms`, falling back to the claim file's mtime for records written before that stamp existed (publishing by `link` leaves the mtime intact), so a legacy claim ages out instead of blocking its generation forever. Exhausting the claim slots, an unreadable claim, an unreadable lock, a live reclaimer, or a claim too young to be debris all fail safe: the caller reports the agent busy.

Lock and claim records carry a `pid_epoch`, and holders are checked with the rendering-side identity rule rather than a bare liveness probe — otherwise one recycled PID would make a long-dead holder look alive forever and wedge that generation permanently. That check is **uncached**: stepping over a claim or reclaiming a lock hands a generation to a second process, so it may no more be decided from a cached process-start read than a signal may. It is the rendering-side rule made uncached, NOT the stricter destructive rule — the destructive rule treats absent evidence as "not current", which would make every legacy record with no epoch instantly stealable and turn a wedge into a live steal. That epoch is the writer's REAL process start time, deliberately unlike `claude_pid_epoch` / `watchdog_pid_epoch`, which are PID-WRITE stamps taken moments after their process starts: a lock is acquired at an arbitrary point in its holder's life, so a write-time stamp would sit outside the margin and read as recycled immediately. A record written without an epoch, or a live PID whose start time cannot be read, still reads as alive — neither absence is permission to steal.

The lock stale threshold must stay strictly greater than the process-start cache TTL, and that ordering is asserted at module load rather than left to a comment. Reclaiming takes two independent judgments — the generation is old enough, and its holder is gone — and if a cached "holder is gone" observation could outlive the age gate, both could be wrong at the same instant and a live lock would be stealable with no syscall failure anywhere. The gates re-probe uncached, so this ordering is not what makes reclamation safe; it is enforced so it can never quietly become so again.

A lock whose body reads successfully but is definitively not a record (a zero-byte file left by an older binary, or corruption from outside this protocol) is reclaimable through the same claim protocol once its mtime is past the stale threshold, keyed on a generation token derived from its size and mtime. A lock that cannot be READ at all remains unavailable evidence and is never removed.

**PID observation safety**: Only `ESRCH` is affirmative PID absence. `EPERM` and unexpected signal-0 failures are unavailable observations and fail open as alive for state rendering. After signal 0 confirms that a PID exists, inability to read its process start time is also `unknown` and fails open as alive for state rendering. A process start outside the documented margin on either side of its PID-write epoch is affirmative evidence that the numeric PID identifies another generation. Destructive signaling uses a stricter, uncached check immediately before `SIGTERM`: the PID-write epoch and process start must both be available and affirmatively match. The governing rule is that a cached process-start read may RENDER a state but may never AUTHORIZE a teardown, and state detection both renders and reaps: the gate that concludes `stopped` from `claude_pid` re-probes uncached before its reap runs, so a cache entry left by a recycled PID cannot cost a live agent its session. When that reap is memoized as a no-op (see the cleanup memo above), no teardown follows and the re-probe is skipped: the cached read only renders, and the reap re-checks the same memo before doing anything. The `tmux kill-session` that tears down a husk is destructive in the same way and takes the same standard, and so is the watchdog `SIGTERM` that would otherwise precede it: when the `stopped` verdict came from reading `claude_pid`, EVERY destructive act on that pass — the watchdog signal as well as the session kill — is withheld outright if that PID is affirmatively live and current. The per-signal identity check cannot stand in for this, because the watchdog of a wrongly-stopped agent is itself live and current and so passes that check; withholding only the session kill leaves a live agent running with no watchdog, and therefore no message delivery and no state updates. Verdicts derived from tmux evidence are deliberately unaffected — an agent whose pane is authoritatively dead still loses its session even though its PID is alive, which is the case that teardown exists for. Missing legacy epochs, unavailable start-time observations, and changed/recycled generations skip the signal. A skipped signal is reported only when it is informative — the PID is alive but has no recorded epoch, an unreadable start time, or a start that no longer matches — and those lines are rate-limited on the same interval as the tmux observation diagnostics. An affirmatively DEAD PID is skipped SILENTLY: nothing was withheld from a live process, and cleanup runs on every pass over every already-stopped agent, so logging it would rotate away the very lifecycle history the interval protects. The per-agent watchdog records its own PID epoch in transient state so it is subject to the same identity rule on BOTH paths: the destructive path uses the strict check before signalling it, and the fast-path that decides whether to TRUST a cached transient snapshot uses the rendering-side check (PID-only for legacy transients with no recorded epoch, fail-open when the start time is unavailable). A bare liveness check on that fast-path would let a recycled PID authorize a stale snapshot for up to the transient freshness window.

**Dead-pane safety**: Pane contents are not authoritative lifecycle evidence. The text `Pane is dead` can legitimately appear while an agent reviews source or test output. Consumers may use that text only as a reason to query tmux's `#{pane_dead}` metadata; only authoritative dead metadata can trigger `stopped` or teardown. The pane probe uses `list-panes -s` and calls the session dead only when every pane across every window in the exact session reports dead. When the probe shares one tmux call with a capture (the per-agent watchdog tick, below), its `#{pane_dead}` values are read only from the lines that come before an end marker printed by tmux, and those lines carry a random per-call nonce. tmux prints them before `capture-pane` runs, so no pane text can be read as pane state, even text that copies the nonce. A line without the nonce, or no end marker, makes the pane state `unknown`.

**Per-agent watchdog**: A failed pane capture does not start the watchdog's tmux-gone grace period. The watchdog first performs an exact `tmux has-session` probe, logs bounded capture/probe details once per failure episode, and remains alive for `live` or `unknown`. A successful capture is also paired with authoritative all-window pane metadata so a readable remain-on-exit pane cannot refresh transient state forever. Affirmative exact-session absence or an all-pane-dead result starts the existing 10-second grace period; unknown pane metadata preserves the watchdog. The capture and the pane probe are ONE tmux client per tick: the command sequence `list-panes -s … ; display-message -p "<nonce> end" ; capture-pane …` (`captureTmuxWithPaneState`, `src/tmux-poller.ts`). tmux stops a sequence at its first failing command and exits 1, so any non-zero exit counts as a failed capture and gets the same `has-session` probe. In steady state every tick, in every state, starts exactly one tmux client: state handlers read this tick's capture instead of capturing again, and the watchdog's notification snapshot is read from disk only (no `tmux list-sessions`). Other tmux clients come from events, never from steady state: the `has-session` probe after a failed capture, the dead-pane log when the grace period starts, startup-prompt and agy overlay answers, the rate-limit bypass, the first `api_error` tick of an episode, the `unknown` debug log, compact-cancel and auto-compact keys, brokered requests, and message delivery.

**ANSI stripping**: Tmux output used for compacting/rate_limited checks must have ANSI escape sequences stripped before pattern matching.

**Trailing-blank strip before the window**: `captureTmuxOutput` uses `tmux capture-pane -J -E -`, which appends blank padding rows below the live TUI chrome. Every last-N-line detector therefore strips trailing blank/whitespace-only lines BEFORE taking its slice (via the shared `stripTrailingBlanks` in `src/parse-state.ts`, used by both `src/agents.ts` and `src/parse-state.ts`). Without the strip, the window is spent on blank padding and a current banner (which renders above the chrome) falls outside it — a false NEGATIVE.

**Capture unit — logical lines (`-J`)**: `captureTmuxOutput` passes `tmux capture-pane -J`, so captures are **logical lines** — tmux's soft-wrapped continuation rows are rejoined into one line (program-emitted `\n` are preserved) and trailing spaces are preserved rather than truncated. All the last-N-line windows above therefore count **logical lines, not physical terminal rows**. Because one logical line now carries the content of several old physical rows, a finished "sticky" banner (rate-limit / compacting / background-tasks) lingered in the old fixed windows for longer wall-clock and could re-classify — and, for `rate_limited`, re-nudge — an already-recovered agent. The stale-sensitive windows were therefore tightened below the historical 15. **Window sizing accounts for the TUI chrome**: a *current* banner does not render at the very tail — it renders ABOVE the input box + status bar. After the trailing-blank strip, an idle Claude pane still has ~7 non-blank chrome lines (interior blank separator + input box's 3 lines + 3 status-bar lines) below a banner, so a single-line banner sits at `[-8]` and a two-line banner box at `[-9]`. The windows must clear (chrome + banner) or a genuinely-current banner is MISSED — a false negative that is worse than the stale re-nudge the tightening set out to reduce. Final sizes: **compacting 5 → 10**, **rate-limit 15 → 12**, **background-tasks 15 → 8** logical lines (`RATE_LIMIT_WINDOW` / `COMPACTING_WINDOW` / `BACKGROUND_TASKS_WINDOW` in `src/agents.ts`; the mirror stale windows in `src/parse-state.ts` are `RATE_LIMIT_STALE_WINDOW` = 12 / `COMPACTING_STALE_WINDOW` = 10). The Claude background-task window stays at 8 because its `⏵⏵` marker lives IN the status bar at `[-1]` — it is caught by any window once trailing blanks are stripped. Gemini background tasks instead use the variable-height section below the latest input box (§19.7). The generic running / waiting / complete / tool-waiting windows are deliberately left wide (5 / 15 / 20) to avoid false negatives.

### 1.3.1 State Writes

State is written to `meta.json` by exactly five actors:

| Actor | When | State written |
|-------|------|---------------|
| **Stop hook** (`ib hook-status`) | Claude becomes idle | `waiting`, `complete`, or `running` (nudge case) |
| **PreToolUse hook** (`ib hook-check-path`) | Before every tool call | `running` |
| **UserPromptSubmit hook** (`ib hook-mark-running`; codex: `ib hooks codex-user-prompt-submit`) | Input arrives (incl. `tmux send-keys` from another agent) | `running` (guarded — bails only if current state is `stopped`) |
| **`ib send`** | Message sent to agent | `running` |
| **`ib resume`** | Agent resumed from stopped | `running` |

The stop hook is the primary state authority. Its detection logic:

1. Check `last_assistant_message` (from stdin JSON): if the last non-empty line is `"WAITING"` → write `waiting`. If `"I HAVE COMPLETED THE GOAL"` → write `complete`.
2. If neither matched → write `running` and nudge the agent ("Resume your work, or end with 'WAITING' or 'I HAVE COMPLETED THE GOAL' as your final line.").

The stop hook does NOT parse tmux output for state detection. Tmux parsing for `rate_limited` and `compacting` is done only by state consumers at read time.

**Atomic writes**: State updates to meta.json use atomic write (write temp file, rename) to prevent partial reads. The `state` field is added alongside existing meta.json fields — all other fields remain unchanged, except `ack` (§8.5.2).

**Ack invalidation**: all of these actors (and the codex/agy hooks) write through `writeAgentState`, which deletes a manager's `ack` (§8.5.2) in the same locked write whenever the stored state CHANGES. Rewriting the same state keeps it.

### 1.3.2 Legacy State Detection (parseState)

The legacy `parseState()` function and its 14-priority tmux pattern matching system remain in the codebase but are no longer used for primary state detection. They are retained for:
- **Compacting detection**: Checking "Compacting conversation" in the last 10 logical lines of tmux output (see §1.3 "Capture unit — logical lines")
- **Rate limit detection**: Checking rate limit patterns in the last 12 logical lines of tmux output
- **Backward compatibility**: The bash `ib` reference implementation still uses tmux-based state detection (note: the `-J` logical-line capture and the tightened stale windows are intentional divergences from bash — see §1.3)

The legacy parseState priority order is documented here for reference:

   | Priority | Window | Pattern | State |
   |----------|--------|---------|-------|
   | 1 | Full input | Workspace trust/import prompts AND no startup markers | `creating` |
   | 2 | Last 10 logical lines | "Compacting conversation" (stale window, was 5; sized to clear the TUI chrome below a current banner — see §1.3) | `compacting` |
   | 3 | Last 5 logical lines | `(Esc to interrupt`, `(ctrl+c to interrupt`, `⎿  Running` | `running` |
   | 4 | Last 15 logical lines | `⎿  Waiting` (tool waiting) | `waiting` |
   | 5 | Last 12 logical lines | `rate_limit_error` or usage limit phrases (case-insensitive; stale window, was 15; sized to clear the TUI chrome below a current banner — see §1.3) | `rate_limited` |
   | 6 | Last 15 lines | `I HAVE COMPLETED THE GOAL` (excluding single-quoted instances) | `complete` |
   | 7 | Last 15 lines | Standalone `WAITING` on its own line (unless ⏺ appears after it = stale) | `waiting` |
   | 8 | Last 15 lines | `ctrl+b ctrl+b` or `thinking)` | `running` |
   | 9 | Last 15 lines | Thinking spinners (✽✶✢·✻✳) at line start (excluding hook spinners, completion timers) | `running` |
   | 10 | Last 15 lines | Permission prompts ("Enter to confirm" + trust/imports) | `creating` |
   | 11 | Last 20 lines | Spinners with interrupt markers (broader window) | `running` |
   | 12 | Last 15 lines | Background tasks pattern (`⏵⏵.*·\s\d+\s`) | `running` |
   | 13 | Last 15 lines | "running stop hook" without ⏺ (race condition) | `creating` |
   | 14 | — | No patterns matched | `unknown` |

### 1.4 Retiring an Agent

Retire (`ib retire <id>`) stops an agent and creates a rehirable archival
snapshot:

1. **Prepare recovery state before destructive teardown**:
   a. Retain the exact worktree HEAD at
      `refs/itsybitsy/retired/<archive-key>/head`
   b. Save `git diff --binary HEAD` as `worktree.patch`
   c. Copy non-ignored untracked files without following unsafe symlinks
   d. Abort without stopping the agent if any required snapshot step fails
2. Remove the agent's questions from `user-questions.json`
3. **Teardown sequence**:
   a. Log "Agent retired" to `agent.log`
   b. Capture tmux pane output to `output.log`
   c. Kill Claude process (SIGTERM → wait 2s → SIGKILL if still alive)
   d. Kill tmux session
   e. Capture the stopped worktree's `settings.local.json` for the archive
   f. Archive artifacts and publish the versioned `retirement.json` recovery manifest
   g. Remove git worktree (`git worktree remove --force`, fallback to `rm -rf`)
   h. Delete git branch (`git branch -D agent/<id>`)
   i. Remove agent directory
4. Scan and kill orphaned Claude and `bun test` processes (§8.3)

When the caller is a worktree agent inside its itsybitsy sandbox, its watchdog
performs these steps for it (§8.5, lifecycle-request broker); the steps
themselves do not change.

Ignored files, pending questions, transient operation metadata, process IDs,
and queued outbox messages are not recovery state.

### 1.5 Pausing an Agent

Pause (`ib pause <id>`) stops the agent but preserves all state:

1. Take the outbox delivery lock, stop the agent CLI process (SIGTERM → SIGKILL), and confirm tmux session teardown before recording the agent as stopped. If teardown fails, the existing watchdog continues supervising the session.
2. Stop the current watchdog and finish its admitted work (§8.5).
3. Agent directory, meta.json, worktree, branch, and logs are all preserved
4. The agent can be resumed with `ib resume <id>`

### 1.6 Resuming an Agent

Resume (`ib resume <id>`) restarts a stopped agent:

Before any resume mutation, a non-Claude agent whose metadata has `worktree: false` is rejected as unsupported. Only Claude has a no-worktree resume path.

1. Read `session_id` from `meta.json` (required for Claude `--resume`)
2. Write `resume.sh` with `claude --resume <session-id>` command (other CLIs use their corresponding resume command). When kernel sandboxing is enabled and the denial-collector switch is on (it is), it attaches the new launch to the shared per-user collector (`ib sandbox-collector attach`) with the same tag registration, readiness, and cleanup protocol as `start.sh`; the resume writes a new profile with a new attribution tag
3. Confirm the old watchdog has stopped, then start a new tmux session running `resume.sh`.
4. Auto-accept workspace trust
5. **State reset**: Write `state: "running"` and `state_updated_at` to `meta.json` (atomic merge write). See §1.3.1.
6. **Auto-spawn watchdog**: Start a fresh watchdog for the new launch and wait for readiness before reporting success (§8.5).
7. Send the resume nudge: "Resume your work, or end with 'WAITING' or 'I HAVE COMPLETED THE GOAL' as your final line."

**Related — `ib sandbox refresh <id> | --all`**: re-derives an existing agent's
frozen `sandbox`/`paths` block from the current agent-type files and restarts it
through this same resume path so the new policy takes effect (coordinators are
refused; `--all` covers every non-stopped agent in the current repo). See
SPEC-SANDBOX.md §5.6. Refresh applies uniformly to every CLI, including agy: the
resolved toggle determines whether the resumed CLI uses the itsybitsy kernel
wrapper or restores its pre-sandbox process behavior. Tool authorization stays
hook-driven and prompt-free in either case. Refresh is an unsandboxed operator
action; agent hooks deny it. Running agents are paused before policy changes, and failed
transitions restore the prior seal where possible or report explicit recovery.
After restart, the resume nudge tells the agent that its sandbox permissions have been updated.

### 1.7 Archiving

Archive moves agent artifacts to `.itsybitsy/archive/<YYYYMMDD-HHMMSS>-<agent-id>/`:

| File | Action |
|------|--------|
| `output.log` | Copy into a recovery archive, move for historical archives |
| `transcript.jsonl` | Copy the harness transcript on retire or closing merge. A compressed Codex rollout is copied as `transcript.jsonl.zst`. |
| `agent.log` | Copy |
| `meta.json` | Copy |
| `settings.local.json` | Copy into a recovery archive, move for historical archives |
| `debug-logs/` | Copy (recursive) |
| `prompt.txt`, `start.sh`, `exit-check.sh` | Copy |
| `.claude/` | Copy for no-worktree coordinators |
| `retirement.json` | Write for explicit `ib retire` and closing `ib merge` |
| `worktree.patch`, `untracked/` | Copy from the prepared recovery payload |

Nuke creates historical archives without `retirement.json`. Rehire requires
that manifest, including for agents archived by a closing merge.

The transcript is copied after stopping the session. Claude and Codex
SessionStart and agy PreInvocation record the current session ID and any
reported path in `meta.json`. A harness UI switch that has yet to fire a hook
is only observed on its next turn. `ib resume` records the requested session
once the launcher starts and retains the store hints. The archive looks
for the Claude transcript inside the checkout's project directory. For Codex,
Fugu and LM Studio it uses the native index when available, or looks up the
thread in `sessions` and `archived_sessions`. It infers the store from the
reported rollout path when available and otherwise uses `CODEX_HOME` (default
`~/.codex`). It checks an index configured through `sqlite_home` or
`CODEX_SQLITE_HOME`. The rollout's metadata verifies its workspace. A reverted Codex
rollout may reference an earlier file for the retained prefix. The archive
copies the current native file as it exists on disk. For agy it verifies the
workspace against the harness's conversation summaries database before
copying. An absent transcript is skipped. A shared checkout has no exclusive
workspace from which to verify transcript ownership. A source that cannot be
verified or copied produces a warning in the command result and the agent log.
The remaining teardown continues.

### 1.7.1 Rehiring

Retire and closing merge retain the agent worktree's HEAD at `refs/itsybitsy/retired/<archive-key>/head`. Rehire tries that ref first and falls back to `refs/ittybitty/retired/<archive-key>/head` only if it is not found. A resolved ref with a mismatched HEAD is corrupt and never triggers fallback. Existing manifests accept either name; migration does not move refs.

`ib rehire <address>` resolves a local agent or archived identity using §12.3.1.

1. Scan timestamped `archive/*` folders in the selected repo for the resolved ID. Use the newest valid retirement manifest.
2. Reject an active ID/nickname collision, live tmux session, conflicting
   `agent/<id>` branch, missing recovery manifest/ref, or malformed archive.
   Stale worktree metadata is pruned; an unclaimed orphan branch is replaced
   only when it still points at the retained retirement HEAD.
3. Recreate `.itsybitsy/agents/<id>/` and sanitize stale runtime fields:
   clear `claude_pid`/`watchdog_pid`, discard transient state, and set
   `state: "stopped"` while preserving session IDs, deterministic tmux name,
   model/effort, type, hierarchy, nickname, and worktree mode. `auto_retire`
   (§21.3) is dropped: the user rehires an agent to look at or continue its
   work, and with the flag kept the resume nudge would lead it to complete
   again and its new watchdog would retire it.
4. Recreate a worktree and `agent/<id>` from the retained HEAD, apply the
   binary patch, restore safe untracked paths, and restore local settings.
   Regenerate `exit-check.sh` if the archive has no copy.
5. Best-effort restore memberships for teams that still exist, so membership
   remains durable even if session startup must be retried.
6. Delegate session startup to the existing resume pipeline, including tmux,
   state, nudge, and watchdog behavior.
7. Notify the surviving manager (if any) that the sub-agent was rehired,
   best-effort; a delivery failure does not fail the rehire.

Reconstruction failures roll back the partial directory/worktree/branch.
Session-resume failures leave a valid stopped agent so `ib resume` can be
retried. Archives and retained refs remain immutable. Archives without a
supported manifest produce a non-destructive "not rehirable" error.

Rehire rejects archived Codex, Fugu, or agy metadata with `worktree: false`
before reconstructing files or mutating shared state. Claude remains the only
CLI with supported no-worktree rehire.

When the caller is a worktree agent inside its itsybitsy sandbox, its watchdog
performs the rehire for it (§8.5, lifecycle-request broker) and step 1 scans
only the caller's own repository.

A move to or from a paired machine (§20.4 **Moving agents**) will retire the
agent on one machine and rehire it from the carried archive on the other. Only
its check exists so far.

### 1.8 Nuking

Nuke (`ib nuke <id>`) recursively kills a manager and all its descendants:

1. Collect all descendant agent IDs via depth-first traversal of manager relationships
2. For each descendant: remove questions, teardown, and create a historical,
   non-rehirable archive. Nuke also accepts a childless worker, providing an
   explicit destructive escape hatch when a recoverable retirement cannot be
   prepared (for example, after its worktree was manually removed).
3. Clean up orphaned tmux sessions with the repository's own
   `itsybitsy-<repoId>-` prefix whose agent IDs are absent from its agents
   directory. The sweep skips cleanup if it cannot read a valid repo ID or
   list the agents directory. In that case, `ib state --cleanup` can still
   report and remove untracked sessions.
4. Scan and kill orphaned Claude and `bun test` processes (§8.3)

Nuke-all (`ib nuke` with no agent ID) kills all agents in the repository. The `--force` flag skips confirmation but does not change what gets nuked.

**`nuke` is a user-only command.** No agent — worker, manager, coordinator, or `@system` — may run `ib nuke` (single, recursive, or nuke-all). It is a destructive, irreversible teardown reserved for a human at the CLI or the `ib watch` TUI. Enforcement is two-layered, mirroring the `ib new-agent` caller gate (§1a0): (1) the agent-path PreToolUse hook (`checkIbCommandAccess`, `src/hooks/agent-path.ts`) denies any Bash `ib nuke …` up front for every agent — the blanket deny sits ahead of the `@system` early-return so even the system coordinator is blocked; (2) the `ib nuke` CLI dispatch (`src/index.ts`) is a defense-in-depth backstop that resolves the caller (`resolveCallerAgentContext`, `src/ib-commands.ts`) and refuses a verified agent caller (fail-closed on an unverifiable caller). A human / primary-Claude caller resolves to null and is unrestricted. The TUI nuke actions call `nukeAgent` / `nukeAllAgents` in-process (a human driving `ib watch`) and are unaffected. A paired dashboard can nuke one of this machine's agents (`!` on a remote agent, §20.4 "Remote nickname, nuke and reassign"), under its startup human-caller decision; the CLI and the peer-outbox handoff cannot, and nuke-all never reaches another machine. An agent that needs to tear down another agent uses `ib retire` (which remains manager-gated, §1.4) and asks the user for a nuke when a destructive teardown is truly required.

---

## 2. Agent Types

### 2.1 Configurable Agent Types

Agents are assigned a **type** at creation time that determines their behavior, permissions, instructions, and icon. The type system replaces the old binary manager/worker distinction with a configurable, extensible model.

**Type resolution at creation time** (checked in order):
1. `--type <name>` flag — explicit type selection (e.g., `--type worker`, `--type repo-coordinator`)
2. Default → type `"manager"`

**Three default types** are provided via embedded templates that are auto-populated on first run (see §2.7):

| Type | `canSpawnChildren` | Icon | Description |
|------|-------------------|------|-------------|
| `manager` | `true` | `◆` | Manages sub-agents and coordinates work |
| `worker` | `false` | `⚙` | Executes tasks assigned by a manager |
| `repo-coordinator` | `true` | `◇` | Read-only per-repo coordinator that manages agents without writing code (§12.2) |

The system coordinator's type, `system-coordinator`, is a layer file (`spawnable: false`) for the global `@system` agent (§12.1). The two coordinator type names are the constants `REPO_COORDINATOR_TYPE` and `SYSTEM_COORDINATOR_TYPE` in `src/coordinator-type-names.ts`; they are the only coordinator-specific type names.

**All types** are defined as `.md` files in `~/.itsybitsy/agent-types/<name>.md` with YAML frontmatter and an optional markdown body for instructions. The `.md` file on disk is the sole source of truth — there is no hardcoded fallback. Users can edit the default type files, create custom types, or delete the manager/worker files (coordinator types auto-regenerate; see §2.7). See §2.6 for the file format.

### 2.2 Type Properties

The `AgentType` interface defines these properties:

| Property | Type | Required | Description |
|----------|------|----------|-------------|
| `name` | string | Yes | Type identifier. Always derived from the filename — **never inherited** from a parent type, even if the parent's frontmatter declares `name:`. |
| `description` | string | No | Human-readable description. Inheritable (child replaces when present). |
| `canSpawnChildren` | boolean | Yes | Whether agents of this type can spawn sub-agents. Inheritable (child replaces when present, including explicit `false`). |
| `spawnable` | boolean | No | Whether this type can be spawned directly via `ib new-agent --type <name>`. Defaults to `true` when absent. `false` marks layer-only files (e.g. `_all.md`, `_non_coordinator.md`) whose frontmatter permissions and markdown body merge into every spawned agent but which cannot themselves be spawned. **Never inherited** — always read from the target file's own frontmatter. |
| `remoteControl` | boolean | No | **`system-coordinator.md` only** — validation rejects it in any other file (§2.8). `true` launches the system coordinator with Claude Code Remote Control on; `false` or absent keeps it off (§15.4). **Never inherited** — read from the file's own frontmatter, like `spawnable`. |
| `inherits` | string | No | Name of another agent type (filename minus `.md`) to inherit from. Scalar fields override when the child declares them; `permissions.allow/deny` **merge** across the chain (Set-deduped); the `paths:` and `sandbox:` list fields and `toolsIgnoringPaths` likewise **union** across the chain; `repos` **replaces** (not merge) when the child declares it. Cycles and missing parents are errors. Layer files (`spawnable: false`) may NOT use `inherits:`. Empty string (`inherits: ""`) is treated as absent. |
| `icon` | string | No | Display icon — first non-whitespace character is extracted. Inheritable (child replaces when present and non-empty). |
| `model` | string | No | Default model override (used before config fallback). Inheritable (child replaces when present and non-empty — empty string means inherit). |
| `effort` | string | No | Reasoning-effort override (`low\|medium\|high\|xhigh\|max`) threaded to the CLI (Claude `--effort`, codex `model_reasoning_effort`; used before config fallback, default `xhigh`). Inheritable exactly like `model` (child replaces when present and non-empty — empty string means inherit). |
| `autoprompt` | string | No | Single-line prompt text sent automatically via the watchdog outbox (`[sent by watchdog]: ...`) whenever the agent's remaining context percentage crosses a threshold in `autothreshold`. Every `{CONTEXT}` placeholder is replaced with the rounded remaining context percentage (`0`–`100`). YAML block scalars (`\|`, `>`) are rejected by validation and dropped on load. Inheritable like `model`/`effort` (empty string means inherit) and resolved live across `<type>` > `_non_coordinator` > `_all` (coordinators skip `_non_coordinator`). Active only when both `autoprompt` and `autothreshold` resolve non-empty. |
| `autothreshold` | number \| string \| number[] | No | Remaining-context percentage thresholds (`0`–`100`, deduplicated and sorted descending) that trigger `autoprompt`. Accepts a single number (`50`), comma-separated numbers (`50,30,20,10`), inline YAML list (`[50, 30, 20, 10]`), or indented multi-line YAML list (`  - 50`). Inheritable like `model`/`effort` (empty string means inherit). Comparisons preserve raw precision (`remainingPct <= threshold`; rounding applies only to `{CONTEXT}`). Crossings are coalesced per observed sample (crossing multiple thresholds between two samples sends one prompt, and deferred prompts substitute `{CONTEXT}` from the live reading at delivery time); recovering strictly above a threshold re-arms it; a change of reported session identity resets fired state. Compaction suppression uses Claude's compaction banner (Codex compaction detection is not yet implemented; Codex recovery discards obsolete queued prompts once the live reading rises above threshold). Persisted in `meta.transient.json` (`autoprompt_fired`, `autoprompt_session_id`) for per-agent watchdogs and in `~/.itsybitsy/coordinator-autoprompt.json` for `@system`. Queued autoprompts are re-checked at outbox delivery time so observed completion, compaction, session replacement, disabled configuration, or recovery discards obsolete prompts. Unsent drafts defer delivery. |
| `permissions` | object | No | Type-specific `allow`/`deny` permission lists. Inheritable — each list is **unioned across the chain** and Set-deduped. |
| `paths` | object | No | Filesystem policy: `allowRead`, `allowWrite`, and `deny` lists. Each entry is an absolute path, a home path (`~` or `~/x`), a relative path (`./x` or `../x`, anchored at the **main repo root** the worktree was spawned from), or a glob (a relative glob is anchored first, then compiled). Bare names are rejected. Inheritable — each list **unions** across the layers (`_all.md` → `_non_coordinator.md` → the `inherits:` chain → the leaf). `deny` wins over any allow at any depth; otherwise the **most specific** matching entry decides (`allowWrite` grants read+write, `allowRead` grants read-only), and the same path in both lists **writes**. A **missing** `paths` key equals empty lists equals **strict**: the worktree plus the runtime roots only. Resolved to absolute paths at spawn and frozen in `meta.json`. See §6.1 for enforcement. (Replaced the retired `allowedPaths` field — SPEC-PATH-ALLOWLIST.md §6.11.) |
| `sandbox` | boolean or object | No | Kernel sandbox switch and rules. Boolean shorthand sets enablement; object form accepts boolean `enabled` plus `rawAllow` and `domains` lists. Most specific explicit enablement wins across applicable layers and ancestors; omission inherits and final resolution defaults to `true`. Lists union independently. Frozen in metadata at spawn; refresh applies updated type settings. Hooks enforce `paths` even when kernel sandboxing is disabled. |
| `toolsIgnoringPaths` | string[] | No | MCP tools whose calls skip the PreToolUse path checks, because their `path`-like arguments are not local files (e.g. sosumi's documentation page `path`). Each entry is an exact `mcp__<server>__<tool>` or a server-wide `mcp__<server>__*`; validation rejects anything else, including every built-in tool, a bare `*`, `mcp__*` and an empty server name, and the loader drops invalid entries. The tool must still pass `permissions.deny` and `permissions.allow`, which the hooks match by exact tool name only (the `mcp__<server>__*` form is honored only here; name each MCP tool exactly in allow and deny); Bash and built-in tools are never affected. Inheritable — **unions** across the layers and the chain like `permissions.allow`. Frozen in `meta.json` at spawn for Claude agents; codex and `@system` resolve it live. See SPEC-PATH-ALLOWLIST.md, "Tools that skip path checks". |
| `repos` | string[] | No | If defined, this type can only be spawned in repos whose basename or registered nickname matches an entry. Checked by `ib new-agent` before any worktree/tmux/agent-dir allocation. `undefined` = no restriction. **Empty list is rejected at validation** (an unspawnable type is almost always a YAML typo). Inheritable — **replaces** (not merges) when the child declares it. |
| `markdownBody` | string | No | Template body for custom instructions (see §6.3.1). Inheritable — the final body is the **concatenation of every non-empty body in the inheritance chain, root-first, joined by blank lines**. Root-first means the oldest ancestor's body appears first and the leaf (child) appears last. Example: `C inherits B inherits A` yields `A_body\n\nB_body\n\nC_body`. Empty bodies in the chain are skipped so a missing-body ancestor doesn't leave stray blank lines. |

The watchdog and the outbox check the same CLI context source. Claude uses its statusline record (§6.6.2). Codex-backed CLIs use the displayed remaining percentage from their configured context gauge or native hint footer. A hidden gauge pauses delivery. Antigravity can use a custom statusline rendering `<model> | Context: N%` from its integer used percentage. Its native footer provides no context reading. An Antigravity gauge can stay stale after compaction until the next model turn. Once the banner clears, ib cannot distinguish that value from a fresh measurement. Delivery uses the latest reported measurement and current template once the composer is ready.

The key behavioral distinction is `canSpawnChildren`:
- **`true`** (manager-like): Can spawn sub-agents, Task tool is intercepted to spawn ib agents, receives manager-style instructions
- **`false`** (worker-like): Cannot spawn sub-agents, Task tool is denied by intercept hook, receives worker-style instructions

### 2.3 Agent Permissions

When building `<agent-dir>/repo/.claude/settings.local.json` for an agent, permissions are merged from these sources, in order:

1. **Base project settings** — `<repo>/.claude/settings.json`
   - The version-controlled project settings file. Only the `permissions.allow` array is inherited (existing allow entries are harmless — they grant access the project already intended). Existing `permissions.deny` entries are NOT inherited — agent deny lists come exclusively from mandatory, config, and type sources below.
   - NOT `settings.local.json` — the `.local` file may belong to a per-repo coordinator or contain repo-specific overrides that should not propagate to spawned agents.

2. **Mandatory permissions** (hardcoded, always added for all agents):
   - `Bash(ib:*)`, `Bash(./ib:*)` — ib commands (both forms to handle PATH vs relative invocation) [^callout]: The TS implementation only includes `Bash(ib:*)`. The `Bash(./ib:*)` form is bash-only, since the TS `ib` binary is always expected to be on PATH.
   - `Bash(git status:*)`, `Bash(git add:*)`, `Bash(git commit:*)`, `Bash(git diff:*)`, `Bash(git show:*)`, `Bash(git log:*)`, `Bash(git ls-files:*)`, `Bash(git grep:*)`, `Bash(git rm:*)`, `Bash(git merge:*)`, `Bash(git rebase:*)`, `Bash(git checkout:*)`, `Bash(git restore:*)`, `Bash(git reset:*)` — git operations
   - `Bash(pwd:*)`, `Bash(ls:*)`, `Bash(head:*)`, `Bash(tail:*)`, `Bash(cat:*)`, `Bash(grep:*)` — filesystem inspection
   - `Read`, `Write`, `Edit`, `MultiEdit`, `Glob`, `Grep`, `LS`, `TodoWrite`, `Task`, `TaskCreate`, `Agent`, `TaskOutput`, `KillShell`, `NotebookEdit`, `WebFetch`, `WebSearch`, `AskUserQuestion`, `ToolSearch` — Claude Code tools
   - **Always denied**: `EnterPlanMode`, `ExitPlanMode`

3. **Layer-file permissions** — `~/.itsybitsy/agent-types/_all.md` and `~/.itsybitsy/agent-types/_non_coordinator.md`
   - `_all.md` — `permissions.allow/deny` from its YAML frontmatter applies to ALL agent types (including coordinators)
   - `_non_coordinator.md` — `permissions.allow/deny` from its YAML frontmatter applies only to non-coordinator agents (i.e. skipped for agents spawned with `--type repo-coordinator`, and for the system coordinator)
   - Both files have `spawnable: false` frontmatter so `ib new-agent --type _all` (or `_non_coordinator`) is rejected — they are permission/prompt layers, not spawnable types.

4. **Type-defined permissions** — `~/.itsybitsy/agent-types/<type>.md` (frontmatter)
   - `permissions.allow` and `permissions.deny` fields from the agent type definition file's YAML frontmatter
   - Coordinator-specific permissions live here (`repo-coordinator.md`), not in `~/.itsybitsy/config.json`

**AskUserQuestion is intercepted and denied**: The intercept-task hook matches `AskUserQuestion` alongside `Task|Agent|TaskCreate` and denies the call with a message directing the agent to use `ib ask "question"` instead. Leaf agents are told to report to their manager rather than asking the user directly. This routes user questions through the dashboard's QUESTIONS pane and the `ib ask` / question-acknowledgement flow rather than Claude Code's built-in multi-choice prompt.

All allow/deny lists are merged and deduplicated. The final result is written to `<agent-dir>/repo/.claude/settings.local.json` along with hook definitions (§6).

**Deprecated config keys**: `permissions.manager.allow/deny`, `permissions.worker.allow/deny`, `permissions.coordinator.allow/deny`, `permissions.all.allow/deny`, and `permissions.repo.allow/deny` have all been removed from `CONFIG_KEYS`. If present in `~/.itsybitsy/config.json`, a deprecation warning is shown at `ib watch` startup directing users to migrate entries into the appropriate agent-type layer file: `permissions.all.*` → `~/.itsybitsy/agent-types/_all.md` frontmatter under `permissions.allow/deny`; `permissions.repo.*` → `~/.itsybitsy/agent-types/_non_coordinator.md`; `permissions.<role>.*` → the corresponding type file.

### 2.4 Sub-Agent Spawning

Agents with `canSpawnChildren: true` spawn sub-agents either explicitly with `ib new-agent --type worker "task"` or implicitly via the Task tool (which the intercept hook converts into `ib new-agent --type worker`). In both cases, the parent's agent ID is automatically set as the `--manager` for the child. The child's branch forks from `agent/<parent-id>`. When invoked from the primary Claude session (no agent context), the intercept hook spawns a manager instead of a worker.

### 2.5 Unfinished Children Check

When a top-level agent (no manager of its own) with `canSpawnChildren: true` signals completion, the stop hook checks for unfinished children. Both bash and TS determine "unfinished" by checking actual tmux state (creating, running, waiting, or complete — but NOT stopped/unknown).

Specifically, it looks for children — agents in `.itsybitsy/agents/` whose `meta.json` `manager` field matches the completing agent's ID. If any exist, the agent receives a nudge message listing them and instructing it to merge or retire each one before completing.

A child acknowledged with `ib ack` (§8.5.2) is still unfinished: it is open on purpose, for human review. When any are listed, the nudge also names them and tells the agent it cannot complete while they are open and must end its turn with `WAITING` instead.

### 2.6 Agent Type File Format

Agent type files are markdown files with YAML frontmatter:

```markdown
---
name: researcher
description: Specialized research agent
canSpawnChildren: false
icon: 🔍
model: sonnet
permissions:
  allow:
    - WebFetch
    - WebSearch
  deny:
    - Write
    - Edit
paths:
  allowRead:
    - ~/Developer/shared-lib      # read a sibling library
  allowWrite:
    - ../shared-output            # relative → anchored at the main repo root
  deny:
    - "**/.env"
---

## Research Agent Instructions

You are research agent `{{agentId}}`...
(template body with {{variable}} and {{#if condition}}...{{/if}} blocks)
```

**Frontmatter fields**: See §2.2 for the full list.

**Template body**: If present, the markdown body below the frontmatter is used as the instruction template at session start (see §6.3.1). If absent, the type adds no text of its own: the agent receives only the layer bodies (`_all.md`, plus `_non_coordinator.md` where it applies).

**Icon resolution**: The `icon` field's first non-whitespace character is extracted and stored in `meta.json` as `agentIcon`. This icon is displayed in the TUI agent tree, CLI output (`ib list`), and status injection.

**Location**: All types live in `~/.itsybitsy/agent-types/<name>.md`. The default types (manager, worker, repo-coordinator) plus three layer files (`_all.md`, `_non_coordinator.md`, `system-coordinator.md`) are embedded in the `ib` binary and auto-populated on first run (§2.7). Source templates are also available in `docs/agent-types/` in the source repository.

**Layer files (`_all.md` and `_non_coordinator.md`)**: These are agent type files with `spawnable: false` frontmatter. They cannot be spawned directly (`ib new-agent --type _all` is rejected with an error), but their `permissions.allow/deny` frontmatter and markdown body merge into every spawned agent: `_all.md` applies to every type; `_non_coordinator.md` applies to every type except the two coordinator types, `repo-coordinator` and `system-coordinator`. The type body is joined after the applicable layer bodies (layer prefix first, then type) in the session-start instruction output — see §6.3.1. `spawnable` is per-file (never inherited) and layer files (`spawnable: false`) **cannot use `inherits:`** — a layer inheriting another type's body would silently prepend that body to every spawned agent's prompt, which is a high-blast-radius footgun. Validation rejects the combination at `ib watch` startup.

**Inheritance (`inherits:`)**: A type may declare `inherits: <parent>` in its frontmatter to build on another type. Chain resolution walks parent-first; the resolver merges **raw parsed frontmatter objects** rather than already-constructed `AgentType` records. This matters because a child's explicit `canSpawnChildren: false` must override a parent's `true` — merging already-constructed records would collapse the "absent vs. explicit false" distinction. See the field table in §2.2 for per-field override / merge / replace rules. Cycles (`A → B → A`), self-inheritance, and missing parents all surface as errors at `ib watch` startup (§2.8) via `validateAllAgentTypes`.

**Repo restriction (`repos:`)**: A type may declare a `repos:` list in its frontmatter to restrict which registered repos it can be spawned in. Matching: when the current repo is registered in `~/.itsybitsy/repos.json`, a match requires the list to contain the repo's basename (`name`) or its nickname. Unregistered repos match only via basename. The check runs in `ib new-agent` *before* any worktree, tmux, or agent-directory allocation so a rejection leaves no residue. The `--name` flag does not bypass this check. An empty list (`repos: []`) is a YAML typo rather than an intentional "unspawnable" marker — validation rejects it.

### 2.7 Auto-Population and init-types

**Auto-population**: On first run (when `~/.itsybitsy/agent-types/` does not exist), the directory is created and populated with the embedded default type files (manager.md, worker.md, repo-coordinator.md, system-coordinator.md, _all.md, _non_coordinator.md). This happens automatically at `ib watch` startup and `ib new-agent` execution. If the directory already exists, no files are written — the user's customizations are preserved.

**`ib init-types` command**: Writes any missing embedded type files to `~/.itsybitsy/agent-types/` without overwriting existing files. Use this to restore accidentally deleted defaults or after an `ib` upgrade that adds new built-in types. Alias: `ib init-agent-types`.

**Embedded templates**: The default type `.md` files from `docs/agent-types/` are compiled into the `ib` binary via text imports. Changes to `docs/agent-types/*.md` are reflected in the binary on recompilation.

### 2.8 Startup Validation

When `ib watch` launches, it validates all agent type files in `~/.itsybitsy/agent-types/` before starting the dashboard (after auto-population). If any file has YAML parsing errors, invalid field types (e.g., `canSpawnChildren` is not a boolean), a `remoteControl:` key in any file other than `system-coordinator.md` (or a non-boolean `remoteControl:` there; §15.4), a **retired `allowedPaths:` key** (now itself an error — it was replaced by the top-level `paths:` block; see §2.2 and SPEC-PATH-ALLOWLIST.md §6.11), an invalid `paths:` block (each of `allowRead`/`allowWrite`/`deny` must be a list of grammar-valid entries — absolute, `~`, repo-anchored relative, or glob; bare names are rejected), a non-string or YAML block-scalar `autoprompt:` value, an invalid `autothreshold:` value (entries outside `0`–`100`, empty entries, non-numeric tokens, or empty lists), a non-string `inherits:` value, `inherits:` on a layer file (`spawnable: false`), a malformed `repos:` value (must be a list of strings; empty lists and bare strings are rejected), a **circular inheritance chain** (`A → B → A`), or a **missing parent** in an inheritance chain, the dashboard exits immediately with error messages describing each issue. This prevents runtime failures from malformed type definitions — inheritance-chain errors in particular surface at startup rather than at spawn time.

### 2.9 Backward Compatibility

Legacy agents (created before the agent types system) that lack `agentType` in their `meta.json` fall back to the old behavior:
- `meta.json` `worker: true` → treated as `worker` type
- Otherwise → treated as `manager` type

The `worker` boolean field is still written to meta.json for backward compatibility with the bash `ib` reference implementation. Its value is derived from `canSpawnChildren`: `worker: true` when `canSpawnChildren` is `false`, `worker: false` otherwise.

---

## 3. Merge Behavior

### 3.1 is_running_as_agent() Detection

The merge strategy depends on whether the caller is an agent or a user. Detection uses two checks:

1. **CWD path pattern**: `/.itsybitsy/agents/<id>/repo` anywhere in the current working directory
2. **TMUX session name**: If inside tmux, the session name starts with `itsybitsy-`

If either check matches, the caller is considered an agent.

**Sandboxed caller (TypeScript only)**: a merge requested by a worktree agent inside its itsybitsy sandbox is run by that agent's watchdog (§8.5, lifecycle-request broker). Neither check describes the requester there, so the broker states it: the caller is an agent, and "the caller's CWD" in §3.2–§3.4 is always the requester's own worktree, `<agent-dir>/repo`.

### 3.2 Pre-Merge Checks

Before merging, the following are verified:

1. Agent directory exists (bash checks directory only; TS also verifies `meta.json` exists)
2. Agent has a worktree directory (`<agent-dir>/repo`)
3. Caller is not inside the agent's own worktree
4. Agent worktree has no uncommitted changes
5. Target branch detection (see §3.3)
6. Agent branch (`agent/<id>`) exists
7. Current directory (caller's CWD) has no uncommitted changes
   - (TS only) a main/master target is then pulled from its remotes — §3.4 step 0
8. Pre-rebase conflict check passes. Bash creates a temp branch and worktree, attempts the rebase there, and cleans up.
   - (TS only) the check makes no branch, worktree or checkout. It replays in memory the commits `git rebase <target>` would replay and stops at the first one that conflicts. It resolves the target once (`git rev-parse --verify <target>^{commit}`), lists the commits with `git rev-list --reverse --topo-order --no-merges --cherry-pick --right-only --parents <target-sha>...<agent-branch>` (the rebase's own list: no merge commits, none whose change the target already has, parents first), and merges each onto the result so far with `git merge-tree --write-tree --name-only --merge-base=<commit>^ <result> <commit>`. A commit whose parent is the result so far is taken as it is, as the rebase fast-forwards it, so a linear branch already on the target's tip runs no merge-tree at all. A branch with merge commits (a manager's) is linearized and replayed even then, as `git rebase` does: it says "up to date" only for a linear history. A single merge of the two tips would not do: it misses a conflict in a commit that a later commit undoes. No hook runs and there is nothing to clean up; git only writes the replayed trees into the object store. Needs git 2.45, the first merge-tree that takes a tree as a side. The check covers conflicts only: a rebase that fails in the agent's worktree for another reason (for example a post-checkout hook that leaves it dirty) is not caught beforehand; §3.4 step 1 aborts it. [^callout: replaces a temp worktree, which cost a full checkout, the repo's post-checkout hooks and a cleanup on every `ib merge` and `ib merge-check`. Measured 2026-11-27 on this repo: `ib merge-check` on a branch with nothing to rebase took 0.85–2.1 s that way; one merge-tree call takes about 25–30 ms, 136 ms for a branch that conflicts in 7 files.]
   - (TS only) a failure names its step (`resolve target`, `list commits to replay` or `replay commits in memory`), then the git command that failed with its exit code and its stderr and stdout, indented. A replay that exits 1 is a conflict: the error starts `Rebase conflict detected between '<agent-branch>' and '<target>'`, lists merge-tree's conflicted files, and shows its messages (its `Auto-merging` and `CONFLICT (...)` lines) without the tree id and file list printed before them. Any other failure says the check could not run. `ib merge` and `ib merge-check` (`mergeCheckAgent`) return the same text and write it to `agent.log`.

### 3.3 Target Branch Detection

The target branch is determined from the caller's context (unless overridden with `--into BRANCH` in bash):

1. `git branch --show-current` — the caller's current branch
2. Fallback to `main` if it exists
3. Fallback to `master` if it exists
4. Error if none found

**Critical**: The target is the current branch in the CWD, not necessarily `main`. When a manager merges a worker, the target is the manager's branch (`agent/<manager-id>`).

The TS `mergeAgent` always uses auto-detection (no `--into` equivalent) since it runs from the dashboard where CWD context is sufficient.

### 3.4 Merge Execution

0. **Pull** (TypeScript only): when the target is `main` or `master`, is checked out in the caller's CWD, and the repo has at least one remote, the target is first pulled from every remote exactly as `ib pull` does it (§9.3 command table: fetch, `--ff-only`, else `rebase --rebase-merges`; a rebase that hits conflicts is aborted). This runs after the §3.2 checks 1–7 and before the item 8 conflict check, so the conflict check, the rebase and the merge all use the remotes' newest main. Any failed remote fails the merge — `Pull of <target> failed, so nothing was merged:` followed by the `ib pull` status lines — before the agent's branch is touched. A successful pull appends its status lines to the merge result, and also to the error when a later step fails (for example the conflict check), since main has already moved. The pull and its outcome are written to `agent.log`. A sandboxed caller (`isSandboxedProcess()`) that merges directly into main — a per-repo coordinator, whose merge is not brokered (SPEC-SANDBOX.md §4C.7) — cannot reach its remotes, so it skips the pull, merges onto the local main, and appends `Did not pull <target> before merging: this process is sandboxed …` (naming `ib pull <repo>` to run from outside the sandbox) to the result instead. No other target pulls: a manager's `agent/<id>` branch has no remote, a repo with no remotes has nothing to fetch, and a detached HEAD (target from the §3.3 fallback) has no checked-out branch to update. `mergeCheckAgent` does not pull.
1. **Rebase**: `git -C <worktree-path> rebase <target-branch>` — rebase the agent's branch onto the target in the agent's worktree
   - (TS only) a rebase already in progress in the worktree (git's `rebase-merge` or `rebase-apply` state exists) is the agent's own, so the merge refuses before rebasing, leaves it alone and writes the refusal to `agent.log`: `A rebase is already in progress in <worktree-path>; finish it with git rebase --continue or git rebase --abort, then merge again`. Only a rebase paused with a clean tree gets this far: an `edit` stop, a failed `--exec`, or a conflict whose resolution leaves `git status --porcelain` empty (committed with `git commit` instead of `git rebase --continue`, or resolved to the HEAD side and staged). One stopped with unresolved conflicts or other changes is refused earlier, by §3.2 item 4, as uncommitted changes. A rebase that fails and is left in progress (it stopped part way, for example on a local change a hook made, which the §3.2 item 8 check cannot see) is aborted with `git rebase --abort`, so the agent's worktree is not left mid-rebase on a detached HEAD. The error is `Rebase failed: <git output>` followed by `The rebase was aborted (git rebase --abort), so agent/<id> is as it was before the merge.`, or, when the abort fails too, the abort's exit code and output and that the worktree is still mid-rebase. `agent.log` records the abort's exit code. A rebase that fails without starting leaves nothing in progress and is not aborted.
2. **Checkout**: `git checkout <target-branch>` — switch to target branch in the caller's CWD (no `-C`; when a manager merges, CWD is the manager's worktree, not the root repo)
3. **Merge** (strategy depends on caller):
   - **Agent caller (manager merging sub-agent)**: `git merge --ff-only <agent-branch>` — fast-forward only
   - **User caller (top-level merge)**: `git merge --no-ff <agent-branch> -m "Merge agent <id> work"` — always creates a merge commit
4. **Automatic push.** When `merge.pushAfterMerge` (§7.2) is on and the merge landed at least one commit on a checked-out `main` or `master`, push the target to each remote listed in step 0. Complete the local merge and closing cleanup (§3.5) or keep operation (§3.6) and release the agent’s `merging` marker before starting the push. Each remote gets the same non-forced `git push <remote> <target>` as `ib push`, with `GIT_TERMINAL_PROMPT=0` so git cannot prompt for HTTPS credentials. If another push updates the same target ref during that push and git reports the expected and actual object IDs differ, retry that remote once using the current branch tip. SSH remotes use the machine’s SSH credentials. A sandboxed caller skips the push and reports how to run `ib push <repo>` outside the sandbox. A merge with the option off, no eligible target, no new commits or no remotes makes no push.

   The dashboard reports the local merge result as soon as the lifecycle work finishes. A push failure raises a separate red notice and leaves the merge in place. The CLI waits for the push report after releasing the agent and prints each remote’s result and a retry hint on failure. The receiving machine uses its own push setting for a paired dashboard merge (§20.4).

### 3.5 Post-Merge Cleanup

After merging, including when there are zero commits to merge:

1. Capture tmux output to `output.log`
2. Kill Claude process
3. Kill tmux session
4. Snapshot the agent's worktree HEAD after any rebase, preserve its local
   settings, and publish the recovery archive. If this step fails, report the
   error and retain the worktree and branch for retry. A landed merge stays
   on the target branch. If seal cleanup fails after publication, keep the
   archive and report its path and retained ref with the error. Retry the
   closing merge after resolving the error. To resume the live agent instead
   after the seal was removed, restore its seal with `ib sandbox refresh`.
5. Remove git worktree
6. Delete git branch
7. Remove questions for this agent
8. Remove the agent directory. If removal fails, the merge result includes a warning with the directory and the filesystem error. Retirement includes the same warning in its failed teardown result.
9. Scan for orphaned Claude and `bun test` processes (§8.3)

**Note on `mergeCheckAgent`**: The TS implementation checks conflicts and counts commits against the shared checkout's HEAD for a worker managed by a shared-checkout repo coordinator. For other agents it uses `main`. The actual merge resolves its target as described in §3.3 and checks the caller's checkout for uncommitted changes.

### 3.6 `ib merge <id> --keep` — Merge Without Closing

`--keep` merges an agent's work **exactly like a closing `ib merge`** and then leaves the agent running on its branch, so it can keep working there; its later commits can be landed again the same way. The only difference from a closing merge is that the post-merge teardown (§3.5) does not run. It is a TS-only flag (no bash equivalent) and does not change the behaviour of `ib merge` without it. `--force` may be combined with it and is a no-op either way (the native merge never prompts).

**What runs** (`mergeAgent(agent, targetDir, { keep: true })`):

1. The same op-marker guard as a closing merge (`merging` in `meta.transient.json`; see `docs/plans/long-running-op-locking.md`): the agent renders `merging` while its branch is rebased and merged, a concurrent merge/merge-check/restart is refused, and the marker is cleared in `finally` so the rendered state falls back to whatever it was.
2. Every pre-merge check in §3.2, unchanged — including item 4 (agent worktree clean) and item 8 (the pre-rebase conflict check). The agent must commit its work before a `--keep` merge; uncommitted edits make it refuse.
3. §3.4 unchanged: rebase `agent/<id>` onto the target in the agent's worktree, checkout the target in `targetDir`, then `--ff-only` (agent caller) or `--no-ff -m "Merge agent <id> work"` (user caller). A conflict fails the same way as a closing merge; nothing tries to resolve it. The agent rebases onto the target itself, and the `--keep` merge is run again. Step 0's pull and step 4's push (`merge.pushAfterMerge`) run as for a closing merge, since `--keep` moves the target just the same.
4. Zero commits ahead of the target → succeed with `Nothing to merge: …` (no rebase, no merge, as in a closing merge).
5. On success: report `Merged agent <id> into <target> at <sha> (<n> commit(s), agent kept running)` and append one line to `agent.log`. **§3.5 does not run** — no tmux capture/kill, no process kill, no worktree or branch removal, no archive, no question removal, no seal removal, no team prune / leave notice (§16.5 applies only to departures), no meta.json write.

**The agent's branch is rewritten.** Step 3's rebase runs in the live agent's worktree, so `agent/<id>` gets new commit SHAs while the session keeps running, and the worktree's files change under that session (the target's newer content appears). The agent is not told. The clean-worktree check keeps uncommitted work safe. Because the rebased tip is then on the target (a fast-forward, or the second parent of the merge commit), a later `--keep` or the eventual closing `ib merge` counts and rebases only the commits made after it.

**Sub-agents of a kept agent keep the old SHAs.** A live sub-agent forked from `agent/<id>` still sits on the pre-rebase commits. Its merge-base with the rebased `agent/<id>` goes back to the older fork point, so `ib diff <sub-agent>`, `ib status <sub-agent>` and the dashboard diff/status panes show the parent's already-landed commits as the sub-agent's own (with a too-high commit count), until the sub-agent rebases onto `agent/<id>` or is merged. Merging the sub-agent usually works: the §3.2 conflict check and the §3.4 rebase (a plain `git rebase agent/<id>`) drop the parent's old commits by patch-id. But the patch-id includes context lines. If the target changed lines near the parent's changes, the rebased parent commits get new patch-ids and are replayed again, and when a later parent commit changed the same lines, the replay conflicts. The sub-agent merge then fails on a commit the sub-agent did not write. The fix is for the sub-agent to run `git rebase --fork-point agent/<id>`, which finds the pre-rebase tip in the `agent/<id>` reflog and replays only the sub-agent's own commits. A plain `git rebase agent/<id>` gets the same conflict.

**Dashboard**: `ib watch`'s `m` key opens the merge confirmation with an unchecked “Keep agent after merge” checkbox. Focus starts on Cancel. Tab or Right cycles Cancel → Merge → checkbox → Cancel; Shift-Tab or Left reverses that order. Space toggles the focused checkbox, as indicated by its hint. Enter activates Cancel or Merge; it does nothing on the checkbox. Confirming Merge passes the checkbox value to `mergeAgent`'s `keep` option; leaving it unchecked performs the closing merge.

**Not affected**: hooks (`agent-path` already treats `ib merge` as manager-only and skips flags when locating the target id; the Stop hook still counts a `--keep`-merged agent as an unfinished sub-agent, which is correct — it must still be merged or retired) and the watchdog (`merging` is a render label only; the same transient marker is already used by merge-check on live agents).

---

## 4. Message Passing

### 4.1 ib send

`ib send <target-id> "message"` sends text to an agent's tmux session:

1. **Resolve target**: Use an exact agent ID or nickname and the addressing rules in §12.3.1. Per-repo coordinators have agent IDs taken from their repo folder name (e.g., `itsybitsy`, or `adamwulf_me` for a folder `adamwulf.me`; §12.2.2), so `ib send itsybitsy "msg"` naturally routes to them via standard ID resolution. See §12.3.1 for full coordinator addressing details.
2. **Verify running**: The target's tmux session must exist.
3. **Local sender identity.** Before direct delivery or watchdog submission, the CLI identifies a worktree caller from its agent record. In a shared checkout or scratch directory it matches the process ancestry against registered agent PIDs and start times, including worktree PIDs. The start and resume scripts export `IB_AGENT_DIR` to Claude, Codex or agy and their child processes. Its value is the canonical agent directory. A sibling tmux window starts with the session environment and does not acquire the agent marker. If process ancestry is unreadable, local attribution matches this directory to a registered, live agent. Older Claude and Codex sessions can use their CLI-specific session ID when it identifies one live agent. Rehire running agy agents after upgrading so their shells inherit the marker. This matters for agents started before the upgrade when process ancestry is unavailable in a shared checkout or scratch directory. A sandboxed manager can use this lookup to reach its own watchdog for spawning. The watchdog verifies the requester and its spawn permission. The live system-coordinator pane sends as `@system`. An identified agent may omit `--from` or name itself. A verified human in an agent checkout sends as the user by default. Human and unidentified callers retain the local `--from` override. Teams record this same speaker in their history and use it for fan-out. Internal notifications retain their explicit sender. Attachment and remote submissions also require the verification described below.
4. **Format message**: If a sender is detected, the message is prefixed. Real agent IDs render as `[sent by agent <sender-id>]: <message>`. Sentinel IDs that begin with `@` (e.g. `@system`, `@<repo-name>`) render as `[sent by <sentinel>]: <message>` — the literal word "agent" is omitted because these are not agent IDs. **User slash/bang passthrough**: a text-only message from the **human user** (no detected sender) whose first character is `/` or `!` is delivered **verbatim with no prefix**, so it reaches the recipient pane in column 0 and fires as a Claude slash command (`/clear`, `/compact`) or a `!`-bang shell command exactly as if the user had typed it directly. The prefix would otherwise push the leading `/`/`!` off the first column and stop the command from running. Explicit CLI attachments always set `noPassthrough` (§4.1.2). An **agent-relayed** message keeps its `[sent by agent ...]` attribution even when it starts with `/` or `!`, so the recipient still knows the source. Only a leading `/`/`!` triggers passthrough — a message that merely *contains* (but does not start with) `/` or `!`, or one whose first non-space character is preceded by whitespace, is prefixed normally. This is a third, narrower "skip the prefix" path alongside `raw` mode (§4.1.1, used by Telegram slash-command passthrough, which suppresses the prefix unconditionally) and the `@`-sentinel rendering above. `raw` is checked **first** in `deliverMessage`, so on a `raw` send the message is delivered verbatim via the raw branch (logged `Received raw message: …`) and the passthrough branch is never reached — passthrough only governs **non-`raw`** user sends (logged `Received command from user: …`). The two produce the same verbatim pane output; they differ only in mechanism and log line. The CLI and the dashboard use the same delivery rules for ordinary user messages. The dashboard trims user input before checking for a leading `/` or `!`, so whitespace entered before a command does not prevent passthrough. This includes the system coordinator’s inline input and `s`-key send dialog, which show `[sent by user <name>]:` when `user.name` is configured and `[sent by user]:` otherwise. **`/restart` and `/respawn` are handled by the dashboard on those two paths:** each intercepts a trimmed, exact-match `/restart` or `/respawn` **before** the verbatim send and instead tears down + rebuilds a **FRESH** coordinator session — `restartSystemCoordinatorFresh()` (`src/coordinator.ts`): `discardSystemCoordinator()` (kill + write the cleared marker so the prior transcript is NOT resumed) → `ensureSystemCoordinator()` → `waitForCoordinatorReady()`. This gives the TUI chat box / `s`-dialog **parity with the Telegram `/restart`/`/respawn` dispatch** (`dispatchSlashCommand`), which does the same fresh rebuild via the injectable `restartCoordinatorCtx` (defaulting to the same helper). All three entry points recognize the commands through the single shared `isCoordinatorRestartCommand()` predicate (exact, case-sensitive, trimmed). This is distinct from the `R` key, which does a **resume**-based restart (`restartSystemCoordinator()`, §13). Other slash commands (`/clear`, `/compact`, `/context`) still reach the coordinator verbatim as above. A consequence worth noting: a future "broadcast to all agents" path built on this non-`raw` chokepoint would send a user `/clear` verbatim to every recipient. **Login code passthrough**: a non-`raw` user send that the `/`/`!` rule does not already cover is delivered **verbatim with no prefix** when the recipient pane's visible screen shows Claude Code's `/login` dialog waiting for the OAuth code. `deliverMessage` reads the screen (`tmux capture-pane -p -J`, visible lines only) for such a send, and `claudeLoginCodePrompt` (`src/parse-state.ts`) matches a line that begins `Paste code here if prompted` among the last 10 non-blank lines with no `❯` prompt line below it. Without this, the prefix makes Claude reject the code ("That doesn't look like the full code"), so a user could not finish `/login` by sending the code, including to a peer's agent or system coordinator from `ib watch` (a user's message from a peer arrives with no sender, like a local user send). The message is still typed with `send-keys -l` and submitted with `Enter`. The recipient log records `Received login code from user (not logged)`, without the code. Agent, sentinel and peer agent/system messages keep their prefix and never trigger the screen read. A failed screen read counts as "no dialog": the message is prefixed and delivered as before.
5. **Send via tmux**: `tmux send-keys -t <session> "<message>"` (no `-l` literal flag), then after a calculated delay, `tmux send-keys -t <session> Enter` separately. [^note] The TypeScript implementation uses `-l` (literal flag) to prevent key interpretation of special characters; the bash version relies on tmux's default key handling without `-l`.
6. **Delay calculation**: `0.1 + (message_length / 100) * 0.5` seconds, clamped to [0.2, 3.0]. Longer messages need more time for the paste to complete in tmux. The `message_length` here is the length of the full formatted message (including the `[sent by ...]` prefix if present).
7. **Logging**: Both sender and recipient get entries in their `agent.log`. Recipient log entries are written with `--quiet` (no stdout echo); sender log entries echo to stdout. [^note] The `--quiet` distinction is bash-specific. The TypeScript `logAgent()` is always write-only (appends to `agent.log` without echoing to stdout) for both sender and recipient. Additionally, in bash when `fromId` is set, the sender's log message ("Sent message to ...") is echoed to stdout; in TypeScript, `stdout` is returned as an empty string when `fromId` is set (only returning `"Sent to <id>"` when there is no sender).
8. **Stdin piping**: Messages can also be provided via stdin (`echo "msg" | ib send <id>` or `ib send <id> < file.txt`) when no positional message argument is given. Both bash and TypeScript support stdin piping when no positional message is provided and stdin is not a TTY.
9. **State reset**: After sending the message, write `state: "running"` and `state_updated_at` to the target agent's `meta.json` (atomic merge write). This ensures that agents in `waiting` or `complete` state are immediately marked as `running` when they receive input. See §1.3.1.

Local recipients and paired agents and coordinators accept repeatable `--attach <file>` arguments (§4.1.2).
Worktree attachment attribution uses the caller’s cwd. It requires a registered repo and a verified Git backlink. Shared-checkout workers (`--no-worktree`) cannot attach files.

**Sandboxed caller, local recipient (TypeScript only)**: a worktree agent inside its itsybitsy sandbox can directly read agent records only in its own repo, so its watchdog resolves the target and sends for it (§8.5, send-request broker). The steps do not change. The sender is the agent itself: `--from` for another agent is refused. A text-only self-send stays direct. For a local `--attach` self-send the watchdog appends to its own queue for normal delivery. When the watchdog cannot take the request (no fresh heartbeat, or a watchdog older than the broker), a text-only send can fall back to direct delivery within the same repo. A local send with attachments from a kernel-sandboxed agent requires the watchdog. A verified shared-checkout repo coordinator can use its live broker. Without one, the CLI reports that local attachments are unavailable. The CLI stages the sources in its protected request directory. The watchdog verifies its own snapshot, publishes it by rename and enqueues the mapping with `noPassthrough`. A validation or staging failure queues nothing. The CLI never falls back to sending the original, unstaged text. Once the watchdog has claimed a request, a timeout or Ctrl-C reports “outcome unknown” because the watchdog may already have queued the message.

**Paired machines.** The CLI verifies human sends by checking the terminal and the complete process ancestry. A controlling terminal or a TTY on stdout or stderr suffices when stdin is redirected. A verified human in a registered agent worktree sends directly as the user. Agent submissions still use the watchdog. A human and the sending machine’s `@system` publish directly to peer-outbox. Every worktree agent hands the raw remote address to its own watchdog, regardless of CLI or sandbox configuration. The watchdog verifies its requester and requires a registered repo. For remote submissions and local attachment submissions it checks the live CLI and its recorded agent ancestor in a single process snapshot. This is defense in depth: a named PID and mutable agent metadata cannot authenticate which process published a queue record. An explicitly sandbox-disabled worktree requires the missing-seal check and a verified Git backlink. The watchdog resolves the address with the normal ambiguity and same-repo-first rules and publishes only a remote match. A bare address with incomplete sandbox visibility follows this same route. When the watchdog resolves it to a unique local agent, a sandboxed worker submits the text or attachments through its ordinary local broker. A send to a remote agent, system coordinator or repo coordinator (§12.3.1) carries text and any explicit attachments. Both machines need an endpoint-owning `ib watch`. The receiver checks that the target’s current delivery pane is alive, enqueues through the recipient’s normal keyed, flat or system-coordinator queue, then acknowledges. Recipients without a live watchdog use the local inline drain, with a delivery lock for tmux and a separate queue-directory flock serializing JSONL appends and drain rewrites. The queue retains `peerSender` to distinguish agent and system senders during delivery. A peer agent is attributed as `[sent by agent <machine>/<registry name>/<agent id>]`, where `<machine>` is the sender's own clean machine name (§17.1 **Clean names**; a sender on an older `ib` sends its display name, which the wire check still accepts and the label then shows). A peer system coordinator is attributed as `[sent by <paired clean name>/@system]` (`cleanPeerName` of the receiver's pairing record). A human retains user formatting, including leading slash and bang passthrough for text-only sends.

Remote sender labels use local caller identity. As with local queues, unsandboxed processes on the account are trusted. The kernel sandbox enforces the boundary.

For a remote target, an explicit `--from` must equal the detected sender. A mismatch fails before the CLI submits the request. A repo coordinator in a registered shared checkout, including one with a dotted id, publishes directly when the existing no-worktree lookup verifies the coordinator record’s process identity. Remote sends from a kernel-sandboxed repo coordinator are refused. The CLI refuses other unidentified senders.

**Unreadable agents directory**: when a target is not found and the `.itsybitsy/agents` directory of a searched repo could not be read, the error names it: `Agent not found: <id> (could not read <dir>; a sandbox may block it)`.

#### 4.1.1 Per-agent outbox queue (serialized delivery)

[^note] **TypeScript only.** To stop two near-simultaneous sends to the SAME agent from interleaving their `send-keys -l` chunks and `Enter` keystrokes (which would merge two messages into one prompt), every delivery path enqueues to the **recipient's queue** and a single drainer types into the tmux session. There is **no central dispatcher**. Each queue has its own lock, and one drainer at a time holds that lock.

- **Queue identity.** Spawn stores `<machine>/<repo>/<agent>` in `meta.queue_key` before the agent starts. It uses the local machine's clean name (§17.1) and the registered repo name, or `~<repoId>` for an unregistered repo (for example, `~3fa9c2d1`). An agent spawned while the machine name was read without cleaning keeps the key it stored (`MacBook Pro/…`); the key is read from `meta.json`, never rebuilt. An absent `repos.json` means an empty registry. An unreadable or malformed registry, or a case-insensitive duplicate of the recipient’s registered name, prevents spawn before the agent directory is created. The duplicate-name error lists the conflicting paths. A fresh spawn reserves its queue directory with an exclusive mkdir. An existing directory prevents spawn, even if a different checkout now owns the registered name. A failed spawn releases its reservation. If removal fails, the spawn reports the original error and a cleanup warning with the queue path.
- **Queue lifetime.** Send, both drains, resume, rehire, teardown, and Claude’s statusline use `~/.itsybitsy/agents/<queue_key>/` for agents with `meta.queue_key`. Changing the machine name or registering, renaming, or removing the repo leaves that queue in place. A send to an agent with a stored key requires its reserved queue directory. If the directory is gone, the send fails and reports the qualified agent ID.
- **Agents without `meta.queue_key`.** These operations use the flat `~/.itsybitsy/agents/<agent>/` folder, which sends can create on demand and existing watchdogs continue to drain. Legacy agents with the same ID in different repos share that queue. Either watchdog can drain its messages, and retiring either agent with readable metadata clears them.
- **Upgrade with kernel sandboxing enabled.** Restart sandboxed senders after upgrading. Any send to a keyed agent that a pre-upgrade watchdog relays lands in the flat folder and is stranded. This includes sends to same-repo peers, cross-repo peers, and team members.
- **Queue file**: `outbox.jsonl` in the recipient's queue directory. One JSON object per line: `{id, message, fromAgent, raw, enqueuedAtMs}`. `fromAgent` is the resolved sender (real agent id, `@`-sentinel, or `""` for the human user). The `[sent by ...]` prefix is **not** pre-formatted at enqueue time — prefix/label resolution (including the `user.name` config read) happens at DRAIN time so the formatting matches the historical behavior exactly. The one thing resolved at ENQUEUE time is `fromAgent` (the sender’s process context is available at submission).
- **`sendMessage` behavior**: for ordinary messages, resolve sender → enqueue → if a **live watchdog** exists (fresh `meta.transient.json` `watchdog_pid` within `TRANSIENT_FRESH_MS` and `process.kill(pid, 0)` alive), return immediately (the watchdog drains); otherwise **drain inline** under the lock (the sender becomes the drainer for this batch — preserves `ib send` to a stopped/complete agent and the coordinator path). Public signature, return shape, and the `sendSpawnCtx`/`setSendSpawnRunner`/`sendDelayOverrideMs` test hooks are unchanged. Before each nonempty Codex or Fugu batch, the drainer captures the visible pane. A blank pane, an unreadable pane, or the folder trust menu keeps the batch queued.
- **The drainer is the single tmux writer**: `deliverMessage(agent, queued)` does the has-session check, prefix formatting, chunked `send-keys -l`, length-scaled delay, `Enter`, recipient/sender logging, and `writeAgentState("running")` for exactly one message. `drainOutbox` pops messages one at a time under the lock with a 250 ms settle gap between consecutive messages so they land as distinct prompts. A delivered message is removed from the outbox (tmp+rename rewrite of the remainder) only AFTER its `Enter` succeeds and it is logged — so a crash mid-batch never redelivers, and a failed delivery leaves an accepted message enqueued. Appends that arrive mid-drain are preserved by re-reading the file before each rewrite and picked up on the next drain. Status notices check the Gemini recipient, subject and any distinct manager before enqueue. A quota stop declines that attempt so the watchdog can retry while the status still applies. If quota appears during delivery, previously accepted notices stay pending while ordinary messages pass. An inline sender that needs a Gemini quota check claims the delivery lock before appending. A busy lock declines the attempt before publication. An unsuccessful inline attempt rolls back its own new record. A duplicate of a previously accepted record stays pending.
- **Per-queue lock**: `.outbox.lock` in the queue directory, an advisory lock via exclusive file creation (`open(path, "wx")`, O_CREAT|O_EXCL). On EEXIST the holder retries with backoff up to ~5 s. After 30 seconds either the watchdog or the inline fallback can reclaim a lock if a fresh PID/start-time check establishes that its owner is gone. The watchdog drains one batch per tick or queue event. An inline owner rechecks the queue after every batch to pick up sends arriving while it types. If a later batch must wait, already-delivered messages keep their successful result. The queue mutation flock is released before typing. The delivery lock records its owner PID, available start time and token; the lock is always released in a `finally`. Both the watchdog drain and the inline fallback acquire the SAME lock, so even a fallback that races a newly-alive watchdog cannot collide.
- **System coordinator**: the system coordinator has no agent dir and no per-agent watchdog, so its outbox + lock live in the coordinator home (`getCoordinatorHome()`). `sendToSystemCoordinator` routes through `sendMessage` with `outboxDir` pointing at the coordinator home, so all coordinator writes serialize against one queue + lock and normally drain inline; on ready polls (`pollSystemCoordinator`), `ib watch` also asynchronously retries draining any pending coordinator outbox records (such as an autoprompt whose inline drain failed transiently). Every coordinator-bound send goes through it: CLI `ib send @system`, watchdog `@system` notifications, Telegram `@telegram` passthrough, the dashboard `s`-key coordinator send dialog (`handleSendToCoordinator`), AND the inline coordinator input field in the coordinator TMUX view (`coordinatorInputField.onSubmit`).
- **Hook nudges**: the Stop hook (`agent-status.ts`) routes its self-nudge and `notify_manager` messages through `sendMessage` attributed to the watchdog sentinel (`fromAgent: WATCHDOG_SENTINEL`, delivered as `[sent by watchdog]: <message>`) instead of typing into tmux directly — both so a hook nudge can't collide with a concurrent `ib send` AND so the recipient can tell a system nudge apart from a human console send (without the prefix, an agent that had just asked a question could misread the `Resume your work...` nudge as the answer to its own question).
- **Cleanup**: `outbox.jsonl`, `outbox.jsonl.tmp`, and `.outbox.lock` are runtime delivery state with no historical value — `deleteAgentOutbox()` deletes them (does not archive) at the same teardown sites as `deleteAgentTransient()` (see `archiveAgent`). Retire, merge, and nuke complete and report any queue files they could not remove. The dashboard shows those warnings in a wrapped, scrollable dialog. If the live metadata is unreadable, teardown uses the prepared retirement snapshot when available. If neither source supplies a trustworthy identity, it skips queue cleanup with a warning.

#### 4\.1.2 Message attachments

**Explicit CLI attachments.** Pass `--attach <file>` once per source. The CLI resolves each argument from the sender’s directory. Inline text, `-f`, stdin and heredocs supply the body. Local and remote attachments share one rule: the receiver gets verified snapshots, and the message refers to those copies. For paired recipients the sender stages verified copies in the handoff directory. The receiving machine creates its own snapshots (§20.4).

The CLI keeps each distinct source open and verifies its size and SHA-256 while streaming in 64 KB chunks. For local sends the CLI stages every file before delivery. For remote sends the CLI stages in peer-outbox or the worktree’s send-attachments directory. The local staging path and the final receiving-machine snapshots are under `/tmp/itsybitsy-attachments-XXXX/<n>/<sanitized name>`. Directories have mode 0700 and files have mode 0600. The agent hook and kernel sandbox make these delivered directories and their contents read-only to agents. Other scratch paths in /tmp remain available. The message replaces whitespace-bounded argument spellings and canonical paths, including quoted forms, and always ends with an `Attachments copied to this machine:` mapping in transfer order. The queue sets `noPassthrough` even for a leading slash or bang. Failure before acceptance removes partial snapshots. Once queued, snapshots remain until OS cleanup.

The sending agent’s read policy applies to canonical source paths. Files under `~/.itsybitsy/peer/` or `sealed/` and their protected identities are refused for every sender. A sandboxed agent opens each source under its kernel policy and requires the opened regular file to have exactly one hard link. To share a multiply linked file, first copy it to a new file. A team shares the verified copies across its normal fan-out.

Local and remote delivery queues open beneath verified directories and accept only single-link regular queue files. Symlinks, FIFOs and other special files are refused before read or append. Appenders repair a missing trailing newline. A flock on the queue directory serializes appends and drain rewrites across processes. Tmux delivery runs outside this lock.

**Dashboard input.** Remote row inputs find attachment candidates on submission using the same path parser and let the user choose which to attach (§20.5), with every path unchecked at first, as in a local send. Local repository-agent message inputs stage attachments only when Send is invoked. Draft edits, drag/drop, and cancellation before submission create no temporary files. Absolute file references and explicit dot-relative references are parsed as literal data; for a local recipient, relative references resolve from the destination repository root. A fan-out from the `s` dialog's `To:` field resolves them once, against the selected agent's checkout on this machine, and removes its local copy when no local recipient accepts it (§20.5). Terminal backslash escaping, single/double quotes, Unicode, repeated paths, and surrounding prose are preserved. URLs and backtick code spans/fences are left unchanged; an unmatched inline backtick is ordinary text. Missing unquoted slash-command names remain slash commands. For a local recipient, directories and other non-regular files are rejected; no recursive copy is implied.

For a local recipient, live project references are preserved instead of snapshotted: a relative path that stays within the project refers to the receiving agent worktree, and an absolute path inside that worktree stays unchanged. This also permits instructions to create future project files. Containment resolves symlink parents; project links to external files still stage. Relative references leaving the project resolve from the destination repository root. Missing external attachments fail with an actionable error; use backtick code spans when discussing literal paths rather than attaching files. These local rules do not apply to a remote row, nor to a remote New Agent start: there §20.5 governs, so a relative reference resolves from this machine's checkout of the repository, any existing regular file may be attached, and directories and missing paths stay raw text.

Each accepted send uses snapshots in a unique temporary directory under /tmp (under /private/tmp on macOS). Referenced filenames retain their extensions; separate subdirectories prevent same-name collisions and repeated references share a copy. Copies use filesystem APIs without executing message text. Every source is validated and every copy completes before anything is enqueued. Staging/enqueue failure removes abandoned copies and keeps the editable draft. Staged messages carry a queue flag that suppresses slash-command passthrough so a leading temporary file path reaches the agent as ordinary user text.

Queue acceptance commits the send: a later delivery failure leaves the message queued and its snapshots retained, and must not invite the dashboard to enqueue a duplicate. Accepted snapshots are not removed on delivery acknowledgment; they remain available for queued delivery and later reads until external temporary-directory cleanup. Dashboard team sends with recipients record room history after at least one recipient accepts; a total staging failure records nothing, so retrying does not duplicate room history. Ordinary team sends keep the record-regardless behavior of §17.4. The feature does not update path permissions or restart agents. Global system-coordinator sends and ordinary CLI/agent-to-agent sends retain their existing behavior.

Cross-cutting impact: agent lifecycle and metadata policy are unchanged; hooks use their existing temporary-directory floor; watchdog delivery preserves attachment queue metadata and never cleans accepted snapshots; dashboard inputs preserve failed drafts and guard concurrent submission.

### 4.2 ib ask

`ib ask "question"` allows top-level managers to ask the user questions. Both bash and TypeScript implement this command.

1. **Identify the asking agent** using the local caller rules in §4.1. Both `ib ask` and `ib log` use the caller’s own record. An identified agent may omit `--id` or use its own ID, nickname, or qualified local address. The resolved repo and ID must both match. A human can still supply an explicit ID.
2. **Top-level check**: Only agents with no manager (or whose manager has been merged/retired) can ask. Others are told to use `ib send` to communicate with their manager.
3. **Config check**: `allowAgentQuestions` must be `true` (default)
4. **Question storage**: Stale questions from agents whose directories no longer exist are cleaned up. New questions are appended to `.itsybitsy/user-questions.json`
5. **Question ID format**: `q-<unix-epoch>-<6-char-hash>` where the hash is the first 6 hex characters of `md5("$AGENT_ID-$QUESTION\n")` (note: bash `echo` appends a trailing newline to the hash input)
6. **Logging**: The question is logged to the asking agent's `agent.log`.

`ib watch` also lists the questions of agents on paired machines, after the local ones (§20.5).

**Sandboxed caller (TypeScript only)**: a worktree agent inside its itsybitsy sandbox cannot write `.itsybitsy/user-questions.json`, so its watchdog runs steps 2–6 for it (§8.5, ask-request broker). The steps themselves do not change. Such a caller asks only as itself: `--id` for another agent is refused.

**Questions raised by the harness.** The session-start hook raises a question on an agent's behalf when the agent's instructions are over Claude Code's hook context cap (§6.3.1, "Size flag"). These questions use the same storage, ID format, logging and notifications, with two differences: the top-level check is skipped (the question is about the agent, so a sub-agent gets one too), and the same text is recorded only once per agent, because the hook fires again on resume, `/clear` and after each compaction.

### 4.3 user-questions.json Structure

```json
{
  "questions": [
    {
      "id": "q-1704825600-abc123",
      "agent": "agent-a1b2c3d4",
      "question": "Should I proceed with the refactoring?",
      "timestamp": "2024-01-09T20:00:00Z",
      "status": "acknowledged",
      "acknowledged_at": "2024-01-09T20:05:00Z"
    }
  ]
}
```

Fields:
- `id`: Unique question identifier
- `agent`: Agent ID that asked the question
- `question`: Question text
- `timestamp`: ISO 8601 UTC timestamp
- `status`: `"pending"` or `"acknowledged"`
- `acknowledged_at`: Set when `ib acknowledge <id>` is called

Questions from agents that no longer exist (no directory in `.itsybitsy/agents/`) are filtered out when reading.

### 4.4 ib acknowledge

`ib acknowledge <question-id>` marks a question as handled. Only the primary (user-level) Claude can acknowledge — agents are blocked via `is_running_as_agent()` check. The command finds the question by ID, sets `status` to `"acknowledged"` and records `acknowledged_at` with the current ISO 8601 UTC timestamp. On success, both bash and TypeScript print a hint: "Question acknowledged. Use 'ib send <agent-id> "answer"' to respond."

**[^note]** The TypeScript `acknowledgeQuestion` is only called from the TUI dashboard (always user-level), so it omits the `is_running_as_agent()` guard. A paired dashboard's acknowledgement runs it on the machine that owns the question (§20.4 Remote acknowledgements, §20.5).

**[^callout]** `ack` is not an alias of `ib acknowledge` in TypeScript: `ib ack <agent-id>` acknowledges an agent's current waiting or complete state (§8.5.2). Questions are acknowledged with `ib acknowledge <question-id>` only.

---

### 4\.5 Telegram weekly-limit replies

The Telegram dispatcher in `ib watch` acknowledges successfully forwarded message batches when `readClaudeUsage` reports weekly usage at 100%. It sends one direct Telegram notice per coalesced batch, explaining that the Claude weekly limit has been reached and the coordinator may be unable to reply, with the reset duration when known. Messages still reach the coordinator. The check uses the existing local statusline records; it makes no Claude API call, and expired windows stop triggering notices automatically. Missing readings and read failures do not interrupt delivery. `/context` and `/compact` receive the notice because their follow-up requires a model response; `/restart`, `/respawn`, and `/clear` retain their own direct acknowledgements. Unauthorized messages, reactions, and the coordinator-offline confirmation flow do not trigger limit notices.

Cross-cutting review: general agent lifecycle and metadata are unchanged; hooks reuse the existing statusline records without changes; watchdog recovery and nudge timing are unchanged; the `ib watch` Telegram dispatcher owns the reply, with no dashboard layout or input changes.

### 4.6 Telegram coordinator commands

The Telegram dispatcher binds `/clear` and `/compact` to the verified pane and conversation that accepted them. The final tmux input guard compares the conversation and holds the same lock as SessionStart publication. The outbox drops a bound command when SessionStart reports a replacement. Commands wait for an empty composer. A Telegram `/clear` invalidates queued commands targeting the old conversation. Claude allows subsequent requests after 15 seconds if the old conversation persists. Codex and LM Studio can publish the new conversation on the first prompt after `/clear`, so slash commands wait for that verified prompt. Ordinary messages continue to drain during that wait. `/context` reads the Codex gauge from the same pane, and `/restart` and `/respawn` start a fresh process using the current configuration. [Codex SessionStart after `/clear`](https://github.com/openai/codex/issues/25657)

### 4.7 Telegram typing indicator

The active `ib watch` Telegram bridge sends a typing action when the system coordinator's recorded turn state becomes `running`. It refreshes every four seconds while that turn is running and respects any Telegram flood-control deadline across turns. The bridge rechecks the resolved chat against the current allowlist before each action. When the turn state becomes `waiting` or is cleared, the watcher cancels pending typing actions and lets the indicator expire. Watcher shutdown also stops refreshes. Telegram failures are silent. Old typing hook commands return successfully without sending an action.

After installing the updated `ib`, relaunch `ib watch` with that binary. With the system coordinator selected, press `R` to load the new hook flags and resume the saved conversation when available.

## 5. Worktree / Agent Directory Structure

### 5.1 Directory Layout

```
<repo-root>/
  .itsybitsy/
    repo-id                          # 8-char hex, unique per repo
    user-questions.json              # Pending agent questions
    agents/
      <agent-id>/
        meta.json                    # Agent metadata
        agent.log                    # Timestamped event log
        prompt.txt                   # Full prompt text
        start.sh                     # Tmux startup script
        exit-check.sh                # Post-session interactive check
        resume.sh                    # Resume startup script (created on resume)
        settings.local.json          # Staged from the worktree during historical teardown
        .claude/
          settings.local.json        # Live worktree:false Claude settings, passed with --settings
        output.log                   # Captured tmux output (on retire/merge)
        last-nudge                   # Unix timestamp of last nudge (stop hook debounce)
        nudge-recheck                # Marker file for delayed recheck scheduling
        watchdog.log                 # Watchdog process output
        debug-logs/                  # Debug captures from hooks/watchdog/snapshot
          stop-<epoch>-<state>.txt     # Stop hook triggers
          nudge-<epoch>-<state>.txt    # Nudge recheck captures
          watchdog-<epoch>-unknown.txt  # Watchdog unknown-state captures
          snapshot-<timestamp>-<state>-unwrapped.txt  # `S` in `ib watch`, here or from a paired machine (§20.4)
          snapshot-<timestamp>-<state>-wrapped.txt    # The same capture wrapped at the pane width
          snapshot-<timestamp>-<state>-note.txt       # Its note; ~/.itsybitsy/snapshots has <agent-id>-<name> copies
        repo/                        # Git worktree
          .claude/
            settings.local.json      # Agent-specific settings with hooks
          (... project files ...)
    archive/
      <YYYYMMDD-HHMMSS>-<agent-id>/
        output.log
        agent.log
        meta.json
        settings.local.json
        debug-logs/
    prompts/                         # Custom prompt templates
      all.md                         # Injected into all agents
      manager.md                     # Injected into manager agents
      worker.md                      # Injected into worker agents
```

### 5.2 meta.json Fields

```json
{
  "id": "agent-a1b2c3d4",
  "session_id": "550e8400-e29b-41d4-a716-446655440000",
  "tmux_session": "itsybitsy-e5f6a7b8-agent-a1b2c3d4",
  "prompt": "Implement the login page",
  "manager": "agent-parent01" | null,
  "created": "2024-01-09T14:30:00-0600",
  "created_epoch": 1704825000,
  "worktree": true,
  "worker": false,
  "agentType": "manager",         // resolved type name (see §2.1)
  "agentIcon": "◆",               // type icon character (see §2.6)
  "model": "sonnet",              // bash defaults to "sonnet"; legacy agents may have null
  "claude_pid": "12345",          // written after Claude starts (not in initial write)
  "claude_pid_epoch": 1704825010,  // epoch seconds when the current claude_pid was written
  "watchdog_pid": 12346,          // legacy field, if present; current watchdogs publish in meta.transient.json (§8.5)
  "state": "running",             // written by stop hook, ib send, ib resume (see §1.3.1)
  "state_updated_at": 1704825030, // epoch seconds when state was last written
  "paths": { "allowRead": [], "allowWrite": [], "deny": [] }  // resolved + repo-anchored from agent type (§6.1); missing = strict
}
```

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | Unique agent identifier |
| `session_id` | string | UUID for Claude `--session-id` / `--resume` |
| `tmux_session` | string | Full tmux session name (`itsybitsy-<repo-id>-<agent-id>`) |
| `queue_key` | string | Immutable `<machine>/<repo>/<agent>` delivery and usage directory key, set at spawn (§4.1.1). Older agents may lack this field. |
| `prompt` | string | Original user prompt text |
| `manager` | string \| null | Manager agent ID, or `null` for top-level agents |
| `shared_checkout_manager` | string \| undefined | Set at spawn to the ID of the repo coordinator whose shared checkout supplied the agent's worktree base. Reassignment clears it. |
| `created` | string | ISO 8601 creation timestamp with timezone |
| `created_epoch` | number | Unix epoch seconds at creation |
| `worktree` | boolean | Whether agent has an isolated git worktree |
| `worker` | boolean | `true` for leaf agents (`canSpawnChildren: false`), `false` otherwise. Retained for backward compatibility with bash `ib`. |
| `agentType` | string \| undefined | Resolved agent type name (e.g., `"manager"`, `"worker"`, `"researcher"`). Absent on legacy agents created before the type system. `"repo-coordinator"` is what identifies a per-repo coordinator (§12.2.2). See §2.1. |
| `agentIcon` | string \| undefined | Single-character icon from the agent type definition. Absent if the type has no icon or for legacy agents. See §2.6. |
| `model` | string \| null | Claude model name (e.g., "sonnet", "opus", "haiku"), or `null` for legacy agents | [^callout]: Bash defaults `MODEL` to config value then `"sonnet"` before writing meta.json (the null branch in the template is unreachable dead code). TS normalizes null/missing to `"unknown"`. The `string \| null` type is retained because legacy agents may have null values, and display code (bash `ib list`) handles this defensively.
| `effort` | string \| null | Resolved reasoning-effort level (`low\|medium\|high\|xhigh\|max`), or `null`/absent for legacy agents (treated as no override). Stores the **raw itsybitsy level** verbatim; the codex `model_reasoning_effort` mapping happens at launch-arg build time. Re-read by `ib resume` to re-apply the effort flag. See §2 item 3 / §18. |
| `claude_pid` | string | PID of the Claude process (written by `ib write-pid` after start.sh launches Claude — not present in the initial write) |
| `claude_pid_epoch` | number \| undefined | Unix epoch seconds when the current `claude_pid` was written by `ib write-pid`. Refreshed on spawn and resume; absent on legacy agents, which retain PID-only liveness checks. |
| `watchdog_pid` | number | Legacy watchdog PID. Current watchdogs publish their PID in `meta.transient.json` (§8.5). |
| `state` | string \| undefined | Deterministic agent state written by the stop hook, `ib send`, or `ib resume`. Values: `"running"`, `"waiting"`, `"complete"`. Absent on legacy agents or before the first stop hook fires (treated as `"running"` if agent is older than 6s). See §1.3.1. |
| `state_updated_at` | number \| undefined | Unix epoch seconds when `state` was last written. Used for debugging. |
| `ack` | object \| undefined | `{state, by, at, spawner_repo?, coordinator_repo?}` written by `ib ack` (§8.5.2). Current while the state and recorded ownership match. |
| `paths` | object \| undefined | Resolved, repo-anchored filesystem policy (`allowRead` / `allowWrite` / `deny`) from the agent type's `paths:` frontmatter, canonicalized to absolute paths at creation and frozen here. A **missing** key equals empty lists equals **strict** (worktree + runtime roots only). Replaced the retired `allowedPaths`. See §6.1. |
| `sandbox` | object \| undefined | Resolved kernel policy (`enabled`, `rawAllow`, `domains`), frozen at spawn. Enablement uses the most specific explicit type/layer value; only literal false disables and omission defaults true. Enabled launches require valid frozen paths, seal, profile, and proxy; setup errors fail closed. Disabled launches omit the itsybitsy kernel wrapper, proxy, and collector and restore the pre-sandbox CLI launch configuration. Hooks remain active and resolve all tool approvals without user prompts in both modes. Operator refresh applies edited type policy. |
| `toolsIgnoringPaths` | string[] \| undefined | Claude agents only: the MCP tools whose calls skip the PreToolUse path checks, the union of the agent-type layers' `toolsIgnoringPaths:` (§2.2), frozen at spawn alongside the allow list in `settings.local.json`. Read by the Claude hook (§6.1). For non-coordinators it is kept by `/respawn` (`ib respawn`, a pause plus resume), `ib resume`, rehire and `ib sandbox refresh`, so only a new spawn applies an edit. A repo coordinator re-derives it on a reset (`R`, `ib resume`, or `/respawn`, which all re-run `newAgent`); rehiring a coordinator keeps the archived list. Invalid entries are ignored. Absent on agents spawned before the key existed (nothing skips path checks). |
| `auto_retire` | boolean \| undefined | `true` for an agent a scheduled task with auto-retire on started (§21.2): its watchdog retires it once its state is `complete` (§21.3). Only `true` turns it on; absent for every other agent. Rehire drops it (§1.7.1), so a rehired agent is never auto-retired. |

### 5.3 Worktree ↔ Branch Relationship

Each agent's worktree is linked to a git branch named `agent/<agent-id>`:

- Top-level agents (no `--manager`) branch from `HEAD` of the main repo
- Sub-agents of a shared-checkout repo coordinator branch from that checkout's `HEAD` and retain the coordinator's ID in `meta.manager`
- Other sub-agents branch from `agent/<manager-id>` regardless of worker/manager role
- All branches are local (no remote tracking)
- The worktree is at `.itsybitsy/agents/<id>/repo`
- On merge or retire, both the worktree and branch are removed

### 5.4 Diff and Status — Parent Branch Resolution

`ib diff <id>` and `ib status <id>` compare an agent's branch against its parent using `git merge-base`:

- **Sub-agents of a shared-checkout repo coordinator**: diff against the current `HEAD` of the shared checkout
- **Other sub-agents**: diff against `agent/<manager-id>`
- **Top-level agents** (no manager): diff against `main`

Workers with a recorded `shared_checkout_manager` keep using the shared checkout's current `HEAD` after the coordinator retires. This also applies to merge checks and the dashboard's manager diff and commit count.

**Current limitation**: Top-level agents always diff against `main`, even if the agent was created from a non-main branch (e.g., `fix/my-feature`). This means the diff includes commits that are already on the source branch but not yet on `main`. The correct behavior would be to record the base branch at creation time in `meta.json` (e.g., `base_branch: "fix/my-feature"`) and diff against that instead. Until this is implemented, agents created from non-main branches will show inflated diffs.

The `o` keybinding opens the external diff tool at `git merge-base HEAD main`. `O` diffs the agent's worktree against its manager's current commit, either `agent/<manager-id>` or the shared checkout's `HEAD`. It shows in-flight changes alongside the inverse of any changes the manager has committed since the worker forked. It shows a notice when the worker has no manager or the manager's review base cannot be resolved.

### 5.5 Archive Structure

Archives are stored at `.itsybitsy/archive/<YYYYMMDD-HHMMSS>-<agent-id>/` using the local time of archival. The same files as listed in §1.7 are preserved.

---

## 6. Hooks

### 6.0 Execution Contexts

itsybitsy hooks operate across these execution contexts. Each context has different hook installations, permissions, and behavioral constraints:

| Context | CWD | Hooks source | Permissions source | Role detection |
|---------|-----|-------------|-------------------|----------------|
| **Primary Claude** | Any non-worktree path | `~/.claude/settings.json` (global hooks only) | User's own `~/.claude/settings.json` + repo `.claude/settings.local.json` | CWD does NOT match `/.itsybitsy/agents/<id>/repo` |
| **Spawning agent** (`canSpawnChildren: true`) | `<repo>/.itsybitsy/agents/<id>/repo` | Agent's `settings.local.json` (5 hooks: path-check, stop, session-start, permission-denied, intercept-task) | Built per §2.3 with `_all.md` (always) + `_non_coordinator.md` (non-coordinators only) + type-defined permissions | CWD matches pattern AND agent type has `canSpawnChildren: true` |
| **Leaf agent** (`canSpawnChildren: false`) | `<repo>/.itsybitsy/agents/<id>/repo` | Agent's `settings.local.json` (4 hooks: path-check, stop, session-start, permission-denied — NO intercept-task) | Built per §2.3 with `_all.md` + `_non_coordinator.md` + type-defined permissions | CWD matches pattern AND agent type has `canSpawnChildren: false` |
| **Claude `worktree: false` agent** | Shared repo/coordinator working directory | `<agent-dir>/.claude/settings.local.json`, passed with `--settings`; normal user/project sources also load | Built from the same applicable layers as its role above; the hook reads this exact agent file | Explicit agent-bound hook commands and `meta.json`, not the worktree CWD pattern |

**Key distinction**: Primary Claude uses ONLY the global hooks from `~/.claude/settings.json` (§6.7). Per-agent hooks (§6.1–6.6) live either in the isolated worktree settings file or, for `worktree: false`, in the agent-local settings file passed with `--settings`. The agent-local file is an additional explicit settings file, not a setting-source override: normal user/project sources continue to load and may add restrictions. itsybitsy never writes those repository or user files.

**Hook isolation invariant**: `ib retire`, `ib nuke`, and `ib merge` must ensure agent-specific hooks are cleaned from the repo's `settings.local.json` if they were ever written there. The intended flow is:
1. Worktree agent creation writes hooks to `<agent-dir>/repo/.claude/settings.local.json`.
2. Claude `worktree: false` creation writes hooks to `<agent-dir>/.claude/settings.local.json` and passes that file via `--settings`.
3. The isolated worktree or agent directory is removed on retire/merge/nuke.
4. Repository and user settings are never modified by agent lifecycle operations.

**Detection pattern**: The `AGENT_CWD_PATTERN` regex (`/.itsybitsy/agents/([^/]+)/repo(/|$)`) distinguishes ordinary worktree agents from primary Claude. A Claude `worktree: false` session cannot use that CWD signal, so its explicitly passed settings bind hook commands to the agent ID and the handlers resolve role/policy from that agent's `meta.json`.

itsybitsy installs hooks into each agent's `settings.local.json`, plus optional global hooks in `~/.claude/settings.json`. Agents with `canSpawnChildren: true` get six hooks (path isolation, stop, session-start, permission-denied, mark-running, and intercept-task); leaf agents (`canSpawnChildren: false`) get five (no intercept-task).

### 6.1 Path Isolation Hook (PreToolUse)

**Command**: `ib hook-check-path <agent-id>`
**Matcher**: `*` (all tools)
**Hook type**: PreToolUse (runs before tool execution, can allow/deny)

**Decision logic** (checked in order). Steps 1–5 gate and resolve the candidate path; steps 6, 10, and 11 are **structural** and run BEFORE the shared resolver so the hook stays stricter than the kernel inside the agent dir and the main repo; the resolver then folds in the former always-allowed steps 7–9 and the allow/deny decision. This replaces the retired `allowedPaths` field with the single deny-by-default model of SPEC-PATH-ALLOWLIST.md §6.11.

1. **Tool permission gate**: Check the merged `permissions.deny` patterns first; any match denies. Otherwise the tool must match at least one `permissions.allow` pattern. Patterns are either exact tool names (`"Read"`) or bash prefix patterns (`"Bash(git status:*)"` — matches Bash tool where command starts with `git status`). After this tool gate and every applicable structural/path check below complete, Claude's PreToolUse handler emits the final explicit allow or deny before native permission resolution, so neither an allowed nor a denied/unlisted call produces a user prompt.
2. **Bash cd commands**: If the tool is Bash and the command starts with `cd`, the target path is resolved and checked like any other path (as a `read` op). A **bare `cd`** (no argument, or an empty target) resolves to the **home directory** and is checked like any path — home is not a runtime root, so a strict agent is denied.
3. **Bash command scanning** [^ts-only-bash-scan]: Non-cd Bash commands first receive the structural checks for protected-file writes, sibling-agent/main-repo references, relative traversal, and forbidden git directory flags. The advisory scanner then classifies recognizable literal path arguments, including `~`/`$HOME` forms and common write destinations (redirects, `sed -i`, `tee`, `cp`/`mv`, and write verbs), and checks each read or write against the shared access table. The path scanners preserve quoted and escaped whitespace within shell words; single- and double-quoted literal paths, including quoted flag values and redirect destinations, are checked in full. Unicode spaces remain filename content. Unterminated quotes/escapes deny; unsupported mixed quoting and escapes in path-looking words remain conservative denials. A heredoc body is treated as data only when the body walk (§12.2.4) accepts it: the command's first heredoc, opened on its first line with code, with no construct the walk does not model before it, and, under an unquoted delimiter, no `$` or backtick in the body. Any other heredoc body is scanned.

3a. **MCP tools that skip path checks**: a non-Bash tool whose name matches the agent's `toolsIgnoringPaths` (§2.2; exact `mcp__<server>__<tool>` or `mcp__<server>__*`) is allowed here, after step 1's deny and allow checks, with no path extraction. Only MCP tool names can match, so Bash and the built-in file tools always continue to step 4. The list comes from `meta.toolsIgnoringPaths` (§5.2) for Claude agents and live from `_all.md ∪ system-coordinator.md` for `@system`. Details: SPEC-PATH-ALLOWLIST.md, "Tools that skip path checks".

[^ts-only-bash-scan]: **TS-only behavior and accepted limitation.** The bash `ib` immediately allows all non-cd Bash commands after the tool allow-list check. The TS `checkBashCommandPaths()` adds useful early enforcement and Denials-tab visibility for recognizable literal paths, but it is not a complete shell parser: dynamic expansion, subprocesses, and unrecognized command shapes can evade classification. When enabled, the macOS `sandbox-exec` wrapper supplies the outer OS boundary for repository agents and per-repository coordinators (enabled setup fails closed on unsupported platforms; global `@system` is deferred). Explicit false restores pre-sandbox process confinement while retaining the prompt-free hook policy; this scanner is then the only itsybitsy path check for recognizable shell operations and must not be described as complete process confinement.
4. **File path extraction** [^ts-only-notebook-path]: For non-Bash tools, `file_path`, `path`, or `notebook_path` from `tool_input` is extracted, resolved to an absolute path (relative to cwd, then canonicalized as in step 5), and checked.

[^ts-only-notebook-path]: **TS-only behavior.** The bash `ib` only extracts `file_path` and `path` from `tool_input`. The TS implementation additionally checks `notebook_path` to cover Jupyter notebook tools.

5. **Normalize**: resolve `.`/`..` via `path.resolve`, then canonicalize with `canonicalizeAccessPath()` (`src/sandbox.ts`): symlinks resolve through the longest existing prefix, and the rest is kept as spelled. With the agent's kernel sandbox off this is `realpathSync` of that prefix, as it always was. With it on (see the hook invariant below) symlinks resolve with `lstat`/`readlink`, and `realpathSync` (which also corrects the letter case) runs only on a prefix that an allow entry matches, or that leads to a path an allow entry matches, in any case, and that no deny entry matches as spelled. A component that such a deny entry matches takes its on-disk spelling from a listing of its parent once `realpathSync` has opened the parent (the entry with the same dev+ino; none or several throws, and the hook denies), and the walk runs again on the corrected path (at most one pass per component; more throws, and the hook denies).

**Hook invariant (kernel sandbox)**: hook code runs inside the agent's kernel sandbox and must not open (`realpath`, `readdir`, read) a path the agent may not read: the kernel reports each such open as a denial in the agent's DENIALS view, on every tool call. So, when the agent's kernel sandbox is on (`metaKernelSandboxed()`: its frozen `meta.sandbox` policy on macOS, by the launch's own rule — the kernel check `isSandboxedProcess()` is not used per call, because loading `bun:ffi` opens the macOS SDK directory, itself a denial), the hook (a) builds its access table from the `meta.paths` stored by spawn and `ib sandbox refresh` (`canonicalizePathsConfig` output, made unsandboxed) as stored, and canonicalizes the runtime roots and the tmux socket deny root without opening denied paths (`storedPathAccessTable`); (b) canonicalizes every candidate path as in step 5; and (c) when every `worktree: false` record found for the id has its kernel sandbox on, searches for a shared-repo caller only in the repos of the records found for the id, not in every registered repo. In every mode, the hook finds its registered agent by `realpath` of `<repo>/.itsybitsy/agents/<id>` (a runtime root), not of the repo root — except for a layout with a symlinked `.itsybitsy`, `agents` or `<id>` directory, or an id directory in another letter case, where `locateRegisteredAgentDir()` falls back to `realpath` of the repo root as before. With the agent's kernel sandbox off every path is canonicalized as before, so decisions there are unchanged by construction. With it on, decisions are those of the same hook with the sandbox off, except: (1) the hook uses the stored `meta.paths` forms (the running profile's forms) and does not re-resolve them on each call, so if a symlinked entry changes after spawn or refresh, decisions can differ either way, like the profile's; (2) below a directory the hook may not open (one that a deny entry matches as typed, or that the kernel profile does not let the agent read), a component whose letter case differs from the disk can keep the typed case, which can change TABLE decisions only — the kernel enforces the table itself, on the vnode path. The hook-only structural checks (protected writes, other agents' directories, the main repo) compare the EXISTING prefixes of the path by identity: the deepest existing prefix that is the same file (dev+ino, by `lstat`) as one of their anchors (the main repo, the agents dir, the agent dir, its worktree and `.claude`, the agy boundary files, the protected paths) takes that anchor's spelling first (`structuralPath()` in `src/hooks/agent-path.ts`). That covers letter case, Unicode folding (APFS equates `ſ` and `s`) and firmlink aliases such as `/System/Volumes/Data/...` in existing directories (measured live: Seatbelt evaluates the vnode path, so allowRead `/System` does not expose the data volume through that alias). Known limits, where these checks still compare by spelling (also on main, in every mode): (a) a name that does not exist yet keeps its typed spelling, for example a new `.claude/Settings.json` or a protected file that does not exist yet; (b) relative traversal tokens in a Bash command are resolved textually against the cwd (`escapeDenial` in `checkRelativeTraversalPaths`); (c) `name=/path` tokens such as `dd of=/path` are not recognized as paths by the Bash path scanner. Compared with the old hook inside the sandbox, a symlink below such a directory now resolves (the old code kept the typed path). Metadata (`lstat`) is not an open: measured live, the generated profile reports no `file-read-metadata` denial even on a `paths.deny` entry or the tmux socket deny root.

**Structural steps** (run before the resolver; the hook is deliberately stricter than the kernel here):

6. **Protected-write block** (mutation tools only): writes to `<worktree>/.claude/settings*.json`, the agy boundary files (`.agents/hooks.json` and its rule file), and the agent's own `<agent-dir>/meta.json` are protected against self-escalation. For `@system`, the hook also protects its `agent-types/` directory, `config.json`, `repos.json`, `layout.json`, `sealed/`, and `peer/` (the iroh secret key and trusted peers, §12.1.3) against writes. Read access follows the shared path resolver and any authored denies. Protected paths are canonicalized to resolve symlinks. These are hook checks; the global coordinator has no kernel profile in this rollout (§12.1.8).
10. **Other agents' / own non-worktree files**: deny anything under `.itsybitsy/agents/` that is not the agent's own worktree or its own `agent.log` (so `meta.json`, `prompt.txt`, the outbox, and sibling agents stay denied to file tools, stricter than the kernel's `AGENTDIR` write root).
11. **Main repo (outside worktree)**: deny the main checkout — including its `.git` (a kernel write root) — for worktree agents. The worktree and the agents dir are excluded (handled above / by the resolver).

**Shared resolver** (steps 7–9 and 12–13 folded in): the resolved path is decided by `resolvePreparedAccess()` (`src/sandbox.ts`) against the per-agent **access table** built by `src/hooks/paths-table.ts` — normalized `meta.paths` unioned with CLI-appropriate runtime roots. Supported kernel profiles are generated from the corresponding table, so hook and kernel agree. A Write/Edit/MultiEdit/NotebookEdit (and codex `apply_patch`) resolves as a `write` op; Read/Grep/Glob/LS/`cd` as `read`.

**Runtime roots** (injected by code — never in a `.md`): every CLI receives the worktree (read+write), agent dir / `agent.log`, git common dir (read+write), repo agents dir (`REPOAGENTS` — **write** for a spawner, **read** for a non-spawner, keyed on resolved `canSpawnChildren`), the parent repo's `.claude` (`PARENTCLAUDE`, write, spawners only), and the parent repo's `.itsybitsy/repo-id` (`REPOID`, **read-only**, spawners only — `getRepoId` reads it to name and seal a child). Claude — including legacy metadata with an absent model, a safe bare model such as `sonnet`/`opus`, or the `unknown` value produced by `readAgentMeta` — additionally receives its project directory (`~/.claude/projects/<encoded-worktree>`) and scratchpad (`/private/tmp/claude-<uid>/<encoded-worktree>`); `<encoded-worktree>` is the name Claude Code itself uses (`encodeClaudeProjectPath`): every character other than an ASCII letter or digit becomes `-`, and a result over 200 characters is cut to 200 and followed by `-` and a base-36 hash of the path. Those Claude-only roots are omitted from codex, fugu, and agy hook tables, just as they are from those CLIs' kernel parameter sets. **agy** additionally receives its whole `~/.gemini` state directory (read+write) as an **agy-only** runtime root — omitted from the claude/codex/fugu tables — because agy writes both `~/.gemini/antigravity-cli/` and `~/.gemini/config/` at runtime; its OAuth credentials live in the macOS keyring, not there. For a **non-spawner**, the **tmux socket dir is a deny root** (reaching the tmux server is a sandbox escape); a spawner keeps it (accepted, SPEC-SANDBOX §4C.3).

**Resolution rules**: `paths.deny` **wins** over any allow at any depth; otherwise the **most specific** (longest canonical) matching entry decides — `allowWrite` grants read+write, `allowRead` grants read-only, and the same path in both lists **writes**. **No match denies.** A missing `paths` key defaults all three lists to empty. In a partially populated object, only omitted member lists default empty; every populated `allowRead`, `allowWrite`, or `deny` entry is retained and enforced. Neither case implies a wildcard.

**Operator display and generated instructions** use the same normalization: only literal false opts out of repository kernel sandboxing; omitted enablement defaults on, and global `@system` remains off. `ib info` and the dashboard safely render partial path lists. Missing legacy inputs can require operator refresh before an enabled resume passes seal/profile checks. The Codex/Fugu SessionStart hook builds the role instructions (§18.6) from the current frozen policy each time it runs (startup, resume, and after each compaction), so a resume after `ib sandbox refresh` shows the new policy (§18.7). Disabled instructions describe the restored pre-sandbox launch configuration plus the still-mandatory, prompt-free hooks.

**Fail closed**: malformed hook stdin, a non-string `tool_name`, and a **missing or unreadable `meta.json`** all **deny** (Phase B removed the historical allow-on-error fallbacks). A `meta.json` whose `paths` the table cannot be built from (for example a stored entry that is not absolute) also denies; the reason names the error and tells the operator to run `ib sandbox refresh <id>`. The `@system` coordinator has no `meta.json`; its lists come from `_all.md ∪ system-coordinator.md`, resolved **live** at hook time (writes to the agent-types dir are protected by the hook), and a layer that fails to load yields empty lists — strict, never permissive.

**Logging**: Hook denials start with `[PreToolUse] Permission denied: <tool>`, followed by any argument preview and ` — <reason>`. An allow-list miss names the invoked tool, for example `Tool not in allow list: Bash("git status --short")`. For Bash, Monitor, and Antigravity run_command, the live allow-list denial and saved log entry include the entire command. Newlines are escaped so the Denials tab can show the command in one entry. Kernel-denial collection is ON (`SANDBOX_DENIAL_COLLECTOR_ENABLED = true` in `src/sandbox-log-launch.ts`; setting it to false makes new launches omit the collector block and gate, and `ib sandbox-collector stop` ends collection for running launches). Attribution is by tag: every spawn and resume writes a new profile in which every deny (the default deny, every generated rule and every `rawAllow` deny) carries `(with message "ib-agent:<128-bit nonce>")`, and the kernel appends that text as the last line of each denial report. The profile lives in the agent's sealed namespace (`~/.itsybitsy/sealed/sandbox-logs/<sha256(agentDir)>/sandbox.sb`), which the floor denies to every sandboxed agent, and the nonce is never on a command line, so no other agent can learn or forge a tag. Each sandboxed launch's `ib sandbox-collector attach` registers that tag through the sealed tree with ONE per-user collector (`ib sandbox-collector serve`, one `log stream --level default` for all launches, loop once a second; lifecycle is decided by flocks, not timers: the launch that wins `daemon.lock` hands the locked fd to the daemon it starts, a free lock means no daemon and the next launch to win it starts one that re-adopts every live launch, and the daemon exits once no attach holds `clients.lock` shared). The collector accepts only real kernel reports (processID 0, `/kernel`, Sandbox.kext sender, messageType Error) and appends the `[Sandbox]` record, with the OS duplicate count, to the launch whose tag equals the report's last line exactly, never by substring (see `docs/SANDBOX-SHARED-COLLECTOR.md`). The DENIALS pane parses both, plus `[SandboxCollector]` warnings/errors. Every one of these agent.log lines, like every other agent.log line, starts with a `[YYYY-MM-DD HH:MM:SS]` local-time stamp (`src/log-timestamp.ts`; the kernel record's precise time stays in `mach=`), and the pane shows each line with its source tag (`[PreToolUse]`, `[Sandbox]`, `[SandboxProxy]`, `[SandboxCollector]`). Collection is independent of the dashboard and watchdog; its failure remains visible and never bypasses an enabled sandbox wrapper. Control artifacts live under the denied sealed tree; pinned stop descriptors and supervisor-only removal protect replacement launches. A detached stream helper follows a collector-owned pipe lifeline and tears down its own process group without saved-PID cleanup. Collector alerts are counted separately from denials in the pane header. Unattributed, never guessed: a report the kernel truncated (over 1008 bytes; the tag is lost first), a report with an unknown tag, reports while no daemon ran, and every report of a launch started before tag attribution (until its next resume or respawn); an offender name with ambiguous delimiters is counted, not recorded. The rollout guide documents live evidence, bounds, and practical coverage limits.

**Wait hint**: When this hook denies a wait attempt, the agent-facing `permissionDecisionReason` gets `— <WAIT_HINT>` added to it. A wait attempt is a `Monitor` call, or a Bash command that the §6.4 busy-wait detector matches. The hint tells the agent to end its turn with `WAITING` instead of polling. A command started with `run_in_background` wakes the agent when it exits, and the watchdog reports a sub-agent that completes or needs input (§8.5.1). Coordinators (`@system`, and agents with `agentType: "repo-coordinator"`) get a different hint. The watchdog notifies a coordinator about its own subtasks, but not about an agent it started in another repo. So the coordinator hint tells it to schedule a check-in with `ScheduleWakeup` or `CronCreate` and then emit `WAITING`. Only the coordinator types allow those tools. The `agent.log` denial line keeps only the short reason, so the Denials tab does not change. Agents usually get to `Monitor` because Claude Code's own Bash check blocks `sleep N` before any hook runs and recommends `Monitor`. The hint and detector live in `src/hooks/wait-hint.ts`, which §6.4 also uses. The Claude handler is the only one that adds the hint. codex and agy have no `Monitor` or `run_in_background`, so their denials do not change.

**State write side effect**: PreToolUse fires before every tool call, so the path-check handler also writes `state: "running"` to the agent's `meta.json` (via `writeAgentState()`). This flips state out of `waiting` when Claude resumes after a background-tool completion. PreToolUse is used (rather than PostToolUse) because it cannot race with Stop — Stop fires after the final tool call has completed, so a late PostToolUse could overwrite a legitimate `complete`/`stopped` state. Skipped for `@system` (no `meta.json`).

### 6.2 Stop Hook (agent-status)

**Command**: `ib hook-status <agent-id>`
**Matcher**: `*`
**Hook type**: Stop (fires when Claude becomes idle)

**Input**: JSON from stdin with `last_assistant_message` field.

**Detection and state write flow**:
1. Check `last_assistant_message` (last non-empty line):
   - `"WAITING"` → write `state: "waiting"` to meta.json
   - `"I HAVE COMPLETED THE GOAL"` → write `state: "complete"` to meta.json
   - Neither → write `state: "running"` to meta.json and nudge (see below)
2. Write `state_updated_at` (epoch seconds) alongside `state` in meta.json
3. Save debug capture to `debug-logs/stop-<epoch>-<state>.txt`

The stop hook does **not** parse tmux output for state detection. It relies solely on `last_assistant_message` for determining state. Tmux-detected states (`compacting`, `rate_limited`) are handled by consumers at read time (see §1.3). However, when the determined state is `running`, the stop hook checks tmux for background tasks (shared footer detector, §8.5.1) to avoid nudging agents that are actively working via background tasks.

**Rate-limited agents**: If the stop hook fires while a rate limit dialog is showing, `last_assistant_message` won't contain WAITING or COMPLETED, so the hook writes `running` and attempts to nudge. The nudge is debounced (5s) and the rate limit dialog will likely block the nudge from reaching Claude. The watchdog handles rate limit bypass separately (§8.5) by sending Enter and checking Claude plan usage (§6.6.2).

**Actions by state**:

| State written | Condition | Action |
|---------------|-----------|--------|
| `running` | Background tasks active (shared footer detector, §8.5.1) | No action (agent is working via background tasks) |
| `running` | No background tasks | **Nudge** — debounced (5s), sends "Resume your work, or end with 'WAITING' or 'I HAVE COMPLETED THE GOAL'" via tmux |
| `complete` | Uncommitted changes | **Remind commit** — sends message telling agent to commit |
| `complete` | Has manager, and a current acknowledgement covers this `complete` state (`ib ack`, §8.5.2) | No action; logged to `agent.log` |
| `complete` | Has manager | **Notify manager** — sends "[hook]: Your subtask <id> just completed" to manager's tmux [^notify-mechanism] |
| `complete` | No manager, unfinished children | **Remind children** — tells agent to merge/retire all sub-agents; acknowledged children are named with an instruction to stay `WAITING` (§2.5) |
| `complete` | No manager, no children | No action |
| `waiting` | Has manager, and a current acknowledgement covers this `waiting` state (`ib ack`, §8.5.2) | No action; logged to `agent.log` |
| `waiting` | Has manager, background tasks active (shared footer detector, §8.5.1) | No action (agent is working via background tasks — see §8.5.1) |
| `waiting` | Has manager, no background tasks, at least one direct child with `meta.state === "running"` OR `isRecentlyCreated(created_epoch)` | No action (child still working — see §8.5.1) |
| `waiting` | Has manager, no background tasks, no active children | **Notify manager** — sends "[hook]: Your subtask <id> is now waiting for input" |
| `waiting` | No manager | No action |

**Debounce mechanism**: A `last-nudge` file stores the unix timestamp of the last nudge. If less than 5 seconds have passed, the nudge is suppressed. When debounced, a delayed recheck is scheduled (5s later) via a background `bash -c "sleep 5 && rm -f <recheck-file> && ib hooks agent-status <id>"` process, using a `nudge-recheck` marker file to prevent duplicate rechecks. The marker file is removed just before the recheck call so subsequent debounces can schedule new rechecks.

**meta.json write mechanism**: The stop hook reads the full meta.json, adds/updates the `state` and `state_updated_at` fields, and writes it back atomically (write to temp file, `rename()` over original). This preserves all other meta.json fields. The write is a merge, not a replacement.

[^notify-mechanism]: **Bash/TS divergence.** The bash `ib` notifies managers via `ib send "$manager" "message"`, which resolves the manager's tmux session internally. The TS implementation reads the manager's `meta.json` directly to get `tmux_session` and sends via `tmux send-keys` without going through `ib send`. Same end result (tmux input to manager), different mechanism.

### 6.3 Session Start Hook

**Command**: `ib hooks session-start`
**Matcher**: (none — fires on SessionStart)
**Hook type**: SessionStart

**Input**: JSON from stdin with `cwd` field (falls back to `process.cwd()` if absent).

**Role detection** based on CWD and `meta.json`:
- If CWD does not match `/.itsybitsy/agents/<id>/repo` → **primary** (user-level Claude)
- If CWD matches → reads `meta.json` and checks `agentType`, then falls back to legacy booleans:
  - `agentType` is set → role is derived from the type name (`"repo-coordinator"` → coordinator, `"worker"` → worker, else → manager). Instruction generation does not use this role: it composes the text from the type files (§6.3.1).
  - `agentType` is not set (legacy agent) → `worker: true` → worker, else → manager

**Output**: JSON with `hookSpecificOutput.additionalContext` containing role-appropriate instructions wrapped in `<itsybitsy>` tags.

### 6.3.1 Instruction Generation

Instructions are generated based on the agent's type definition:

1. **If `agentType` is set in meta.json**: Load the type definition via `loadAgentType()`. Join the `_all.md` layer body, then the `_non_coordinator.md` layer body (skipped for coordinators), then the type's `markdownBody` (the inheritance-merged template body), each interpolated with the session context variables, and wrap the result in `<itsybitsy>` tags. Empty parts are skipped. A type with no body contributes nothing of its own, so its agent receives only the layer bodies. There is no hardcoded fallback for a typed agent.

2. **If `agentType` is not set (legacy agent)**: Use the detected role (from the legacy `worker` boolean) to select hardcoded manager or worker instructions.

**Template interpolation**: Template bodies support `{{variable}}` placeholders and `{{#if condition}}...{{/if}}` conditional blocks:

| Variable | Value |
|----------|-------|
| `{{agentId}}` | Agent's ID |
| `{{agentManager}}` | Manager's agent ID (empty if top-level) |
| `{{parentBranch}}` | Parent branch name (`agent/<manager-id>` or `main`) |
| `{{worktreePath}}` | Full path to agent's worktree |
| `{{rootRepoPath}}` | Full path to the root repo |
| `{{repoName}}` | Repository basename |
| `{{pathIsolation}}` | Rendered Path Isolation section (from `buildPathIsolationSection()`: the worktree or repo root, the rule that access is limited to that root and the paths the agent type needs, what to do when a needed path is blocked (ask the manager or the user, or use a different path), and the resolved kernel-sandbox state). It does not print the resolved `paths` lists. |
| `{{availableTypes}}` | A short section that points the agent at `ib list-types`, and at `ib show-type <name>` for a full description (from `buildAvailableTypesSection()`). It does not list the installed types. |

Both sections have a fixed size on purpose. Claude Code caps a hook's `additionalContext` at 10,000 characters and gives the agent only a 2,000-character preview above that. Sections that grow with the user's config (path lists, installed types) pushed the manager instructions over the cap.

**Size flag.** The static type files and the `## Teams` block can still push the text over the cap. When the Claude session-start hook renders more than 10,000 characters for an agent, it does two things before it returns the text:

1. It writes a `[SessionStart] instructions are N characters, over the 10000-character hook cap; …` line to the agent's `agent.log`.
2. It raises a question on the agent's behalf (§4.2), so the agent shows in the QUESTIONS pane. The question says that the instructions are too long and that the agent possibly did not read them.

The hook still returns the full text. A failure to write the log line or the question never blocks session-start.

Two cases give the log line only, with no question:

- `allowAgentQuestions` is `false` (§7.2). The config check in `askQuestion` applies to a harness question too.
- The kernel sandbox is ON for a worktree agent. The hook runs in the sandboxed agent process, and `<repo>/.itsybitsy/user-questions.json` is not one of its write roots, so the write fails. `ib ask` from a sandboxed agent does not have this limit (its watchdog writes the question, §4.2); the hook's question is not sent through the watchdog.

The `@system` coordinator and primary Claude have no agent record and get no flag. Codex and agy agents do not use this cap (§18.6, §19.3) and get no flag.

| Condition | True when |
|-----------|-----------|
| `{{#if hasManager}}` | Agent has a manager |
| `{{#if isTopLevel}}` | Agent has no manager |

**Hardcoded instruction sets** (used when no template body exists):

- **Primary**: Available `ib` commands for spawning and managing agents
- **Manager**: Agent identity, worktree path, git context, sub-agent commands, workflow guidance, merge conflict handling (delegate rebasing to sub-agents), state management (`WAITING`/`I HAVE COMPLETED THE GOAL`), ask capability (top-level only)
- **Worker**: Agent identity, worktree path, git context, send/diff/status commands only, state management, communication with manager
- **Coordinator**: Read-only coordination, `ib` commands, code reading tools, no write access

**Other CLIs.** Codex/fugu and agy agents get the same generated instructions (wrapper stripped, plus the skills catalogue): codex through its SessionStart hook's `additionalContext`, like Claude (§18.6), agy through an always-on rule file (§19.3). The generated instructions never include the project's or the user's instruction files; every CLI reads those natively (the "Instruction files" table in §18.6).

### 6.4 Intercept Task Hook (PreToolUse)

**Command**: `ib hooks intercept-task`
**Matcher**: `Task|Agent|TaskCreate|ListAgents|Bash|AskUserQuestion`
**Hook type**: PreToolUse

Intercepts Claude Code's Task, Agent, TaskCreate, ListAgents, AskUserQuestion, and Bash tools and redirects/restricts them in the ib system instead:

1. **AskUserQuestion denial**: Always denied. Managers (and primary Claude) are told to use `ib ask "question"` — which routes through the dashboard's QUESTIONS pane and the question-acknowledgement flow — instead of Claude Code's built-in multi-choice prompt. Leaf agents are told to report to their manager instead of asking the user directly.
2. **Leaf agent denial**: If Task/Agent/TaskCreate is called from a leaf agent (an agent whose type has `canSpawnChildren: false`, detected via CWD + `meta.json`), denies with "Workers cannot create tasks or spawn sub-agents"
3. **Busy-wait denial**: Bash commands whose purpose is to busy-wait/poll for a sub-agent are denied by the detector wherever this hook runs. The detector itself is identity-independent (it does not branch on agent type), but the SHIPPED coverage is whatever roles actually get the hook installed — in production that is managers and coordinators (spawned workers do not get the intercept hook; see install scope below). Matched conservatively: a command that is or starts with `sleep <number>` or `clocksleep <number>`, or a `while`/`until` loop whose body contains `sleep` or `clocksleep`. The agent is told to emit `WAITING` instead of spinning tokens: a `run_in_background` command wakes it when the command exits, and the watchdog notifies it when a sub-agent completes or needs input (§8.5 / §8.5.1). This is the same wait hint that §6.1 adds to its own denials, because Claude surfaces only one reason when both PreToolUse hooks deny. Coordinators get the coordinator variant of the hint, as in §6.1. The busy-wait check runs before the coordinator Bash restrictions (§12.2.4). A one-line polling loop always contains `;`, so if the coordinator check ran first, a coordinator would get the metacharacter message instead of the wait hint. Ordinary Bash (and commands that merely mention "sleep", e.g. `grep sleep file`) passes through. This is why `Bash` is in the matcher for regular agents, not just coordinators.
3a. **`ListAgents` is forwarded to `ib list`**: Claude's own `ListAgents` tool lists Claude Code subagents, not ib agents, so the hook denies it with the `ib list` output (same code path as the CLI, including the watchdog broker for sandboxed agents) as the reason. It is read-only and open to every caller. The path hook (`checkPathAccess`) lets `ListAgents` past the allow list (the deny list still applies) so its own "Tool not in allow list" denial cannot hide the listing.
4. **Only redirects `Task`, `Agent`, `TaskCreate`, `ListAgents`, and `AskUserQuestion`** (and busy-wait Bash, above) — all other tools, including ordinary Bash, pass through
5. **Skip for certain subagent_types**: `Bash`, `statusline-setup`, `claude-code-guide`, `meta-agent`, `ib-merge` pass through unintercepted
6. **Model validation**: Only `sonnet`, `opus`, `haiku`, or empty string are allowed
7. **Spawn behavior**:
   - When called from an agent context: spawns a `--type worker` with the calling agent as `--manager`
   - When called from primary Claude: spawns a manager (no `--type worker`)
8. **Output**: Rewrites the Task invocation to a `claude-code-guide` subagent that simply reports the spawned agent ID

This hook is installed for spawning agents (managers, when the main repo's settings already have the intercept hook installed) and for coordinators (system + per-repo). The hook redirects `Task`, `Agent`, `TaskCreate`, and `AskUserQuestion` tool calls, and additionally denies busy-wait Bash for every agent type that has the hook (which is why `Bash` is in the matcher for regular agents, not only coordinators). For spawning agents, Task/Agent/TaskCreate are intercepted and spawn ib workers. If a leaf agent reaches this hook, those three are denied with "Workers cannot create tasks or spawn sub-agents." `AskUserQuestion` is denied for all callers regardless of role. The hook matcher includes `TaskCreate` so it fires for that tool in addition to `Task` and `Agent` (see §2.2).

### 6.5 Permission Denied Hook (PermissionRequest)

**Command**: `ib hook-permission-denied <agent-id>`
**Matcher**: `*`
**Hook type**: PermissionRequest

This is the defense-in-depth fallback if a request reaches Claude's native permission layer despite the explicit PreToolUse decision. It logs `[PermissionRequest] Tool denied: <tool-name>` to `agent.log` and returns a deny decision, so the request is rejected without surfacing a user prompt. In the normal path PreToolUse has already allowed or denied the tool, with `permissions.deny` evaluated before `permissions.allow`.

[^callout-permission-denied]: **Historical Bash/TS divergence (superseded for the TypeScript implementation).** The bash `ib` has no handler for `hook-permission-denied`; the command reaches its unknown-command case. The current TypeScript hook both logs and denies. This historical difference does not weaken the current no-prompt contract.

### 6.6 Mark Running Hook (UserPromptSubmit)

**Command**: `ib hook-mark-running <agent-id>`
**Matcher**: (none — fires on UserPromptSubmit)
**Hook type**: UserPromptSubmit

Writes `state: "running"` to the agent's `meta.json` the instant input arrives. This covers the case where another agent sends a message via `tmux send-keys` (e.g. a `notify_manager` from a child) — without this hook the recipient would stay labeled `waiting` until its next Stop hook fires. PreToolUse covers the post-background-tool case (see §6.1).

**Stopped guard**: Reads the current `state` from `meta.json` first and bails only if it is `stopped`: a stopped agent has no live session, and `ib resume` writes `running` itself, so a prompt event on a stopped record is stale. A `complete` agent is written `running`: UserPromptSubmit runs before the prompt is processed, so it always starts a new turn (a human typing into a finished agent), and PreToolUse and `ib send` already write `running` over `complete`. (An earlier guard also skipped `complete`, against a UserPromptSubmit firing after Stop, which cannot happen.) The write also ends a manager's `ack` (§8.5.2). No-op when `meta.json` is missing or unparseable. No logging.

**Codex**: codex agents get the same rule from their own UserPromptSubmit hook, `ib hooks codex-user-prompt-submit <id>` (§18.5; `markRunningOnPrompt` is shared). It prints `{}`: codex parses this event's output as JSON, like Stop's.

### 6.6.1 Inject Timestamp Hook (PostToolUse)

**Command**: `ib hooks inject-timestamp`
**Matcher**: `*` (fires after every tool call)
**Hook type**: PostToolUse

Injects the current wall-clock time into the agent's context after each tool call, as `additionalContext` of the form `Current time: 2026-05-29 14:32:07 CDT (epoch 1748547127)` — human-readable local time with timezone abbreviation plus the raw epoch in seconds. Claude only ever gives a conversation a coarse session-level timestamp; this gives the agent a per-message sense of elapsed wall-clock time. Because PostToolUse `additionalContext` is written into the transcript, the timestamps persist for the rest of the conversation (until a compaction) and accumulate into a rough timeline.

**Opt-in**: Gated behind the `hooks.injectTimestamp` config key (default `false`). The hook entry is always present in regular agents' `settings.local.json`, but the body short-circuits (no output, exit 0) unless the config is enabled — so toggling the config takes effect on already-running agents without re-spawning them. Also stays silent if CWD is not inside an agent worktree (defense-in-depth) or if stdin is not valid JSON.

**Scope**: Installed for regular agents only (via `buildHooksBlock({ includeTimestamp: true })`). The system coordinator and per-repo coordinators do not get it. Distinct from the global `inject-status` hook (§6.7), which targets the *primary* Claude session with an agents overview rather than agent sessions with a timestamp.

### 6.6.2 Statusline Command (Claude plan usage)

**Command**: `ib hooks statusline <agent-id>` (the system coordinator uses `@system`)
**Setting**: `statusLine` (not a hook event — Claude Code runs it on every statusline update and shows its stdout in the footer)

Every Claude session ib launches — regular agents, per-repo coordinators, and the system coordinator — gets `statusLine: { type: "command", command: "ib hooks statusline <id>" }` in its settings (`buildStatusLine` in `src/settings-builder.ts`). The command does three things:

1. **Records plan usage.** Claude Code's statusline input carries `rate_limits.five_hour` and `rate_limits.seven_day`, each with `used_percentage` (0–100) and `resets_at` (Unix epoch seconds) — for Pro/Max accounts, after the session's first API response. The command merges them into `claude-rate-limits.json` in the agent's queue directory (§4.1.1) with an `updatedAt` time. A window missing from a later input keeps its previous value, because Claude Code drops a window from its input once it resets, and the reader needs the old `resets_at` to see the reset. When the merged windows equal the stored ones, nothing is written, so `updatedAt` stays the time this session last saw a new reading; the reader relies on that to find the newest report. That folder is writable from the kernel sandbox. The system coordinator records its own usage directly in the coordinator home. An input with no windows writes nothing; an invalid agent ID or a failed write only skips the record. Teardown (`archiveAgent`) deletes the record (and any leftover temp file) before `deleteAgentOutbox`, which removes the empty folder. If a usage file cannot be removed, teardown finishes with a warning naming the leftover path (§4.1.1). If a qualified queue folder remains, it blocks a fresh spawn at that key.
2. **Records remaining context.** From the same stdin payload, it extracts `context_window` (`remaining_percentage`, `used_percentage`, or `context_window_size` + `current_usage`, preserving exact precision) and `session_id` into `claude-context.json` in the same queue directory (or coordinator home for `@system`), skipping unchanged writes and recording `remainingPct: null` for a known session awaiting a sample, including after compaction. `archiveAgent` deletes `claude-context.json` (and any leftover temp files) alongside `claude-rate-limits.json` before `deleteAgentOutbox`.
3. **Runs the user's statusline.** It runs the `statusLine` command the session would show without ib — the project's `.claude/settings.json` one, else the user's `~/.claude/settings.json` one (`settings.local.json` is skipped, like in `buildAgentSettings`) — through `/bin/sh -c` with the same input on stdin, and prints its stdout unchanged, so the footer looks the same as before. The display keys of that setting (`padding`, `refreshInterval`, …) are copied into ib's setting at spawn. ib's own command is never run as the user's statusline. With no user statusline, the command prints nothing.

**Readers** (`readClaudeUsage` in `src/claude-rate-limits.ts`): all sessions share one account, so each window is combined across the system coordinator’s `~/.itsybitsy/claude-rate-limits.json` and each agent record (`combineWindows`). It reads `claude-rate-limits.json` from both flat legacy folders and qualified agent folders under every local machine prefix, including names used before a rename. The current window is the one with the latest `resets_at` (reports within an hour of it are the same window; distinct 5-hour windows are at least 5 hours apart). Its usage is the `used_percentage` of the record with the newest `updatedAt` among the reports of that window. A record is rewritten only when one of its window values changes, so `updatedAt` is when that session last saw a new reading; an idle session re-running its statusline with the values it last saw does not move it. The highest report is not used, because usage can drop within a window: a manual limit reset keeps `resets_at` and lowers `used_percentage`, while idle sessions still hold the reading from before it. Reports that share the newest `updatedAt` (it has 1-second resolution) cannot be ordered, so their average is used. A combined window whose `resets_at` has passed reads as 0% with no reset time; a window no record has reads as unknown. No record gives no reading (`data: null`, `error: false`). The `ib watch` status bar (claude usage, refreshed every 4 minutes) and the watchdog's rate-limit recovery (§8.5) use it.

The status bar omits the `session:` segment when the 5-hour window has ended (`sessionWindowEnded`) or no record has one. Claude Code has no field for whether a plan has a 5-hour limit, and `five_hour` is absent both on a plan without one and between windows on a plan with one. A plan with a limit gets the window back on its next API response, so the segment returns then. The watchdog still reads an ended window as 0%.

**Which sessions write records**: a session gets ib's statusLine when its settings file is written — a new agent, a per-repo coordinator reset (`R` or `/respawn`, which re-runs `newAgent`), and every system coordinator start. Resuming or respawning a regular agent reuses its existing settings file, so an agent spawned before this feature never writes a record. One session with a recent API response is enough for a reading.

**No keychain.** ib does not read the macOS keychain or call the Anthropic usage API. It used to call the API with the OAuth token from `security find-generic-password`; on recent macOS a keychain read from a CLI tool can show a password dialog, and a locked keychain shows one for every read.

### 6.6.3 Codex plan usage (`ib watch` status bar)

The status bar's `codex` segment shows the newer of two readings. Only the dashboard uses it; the watchdog does not read Codex usage.

1. **Session logs** (`readCodexLogUsage` in `src/usage.ts`, every 4 minutes): the last `payload.rate_limits` line of the newest `~/.codex/sessions/**/*.jsonl` that has one. Its time is the line's top-level `timestamp`, or the file's mtime if the line has none. This reading goes stale when a window resets and no codex session runs afterwards, and OpenAI also resets weekly windows early for everyone. A stale reading shows `codex weekly:100% (now)`.
2. **Live probe** (`fetchCodexLiveUsage` in `src/codex-live-usage.ts`): runs `codex app-server`, which speaks JSON-RPC over stdio, one JSON object per line, with no `"jsonrpc"` field. The probe sends `initialize` (`params.clientInfo` = `{name: "itsybitsy", version: "1"}`). When that answers, it sends the `initialized` notification and `account/rateLimits/read` (no params). It takes the response with the matching id and skips notifications such as `account/rateLimits/updated`. Then it closes stdin and sends SIGTERM, with SIGKILL 2s later if the server is still running. The result's `rateLimits` snapshot (the server's `codex` bucket) has `primary`/`secondary` windows of `{usedPercent, windowDurationMins, resetsAt}`, where `resetsAt` is in Unix seconds. These are mapped to the session-log shape and classified by window length, as for the logs. The probe has a 15s limit and never throws. A missing `codex`, an error response (no login: `codex account authentication required to read rate limits`; an API-key account: `chatgpt authentication required to read rate limits`), a timeout, or an answer with no windows each give an error result. The request starts no thread, so no hook fires (ib registers codex hooks only as per-spawn `-c` flags, §18.5) and no session log is written. It spends no quota. Shapes are from openai/codex `rust-v0.165.0`.

**Which reading shows** (`newerCodexReading`): the live reading if its fetch time is at or after the log record's time, else the log reading. A codex agent that runs after a probe writes newer records, so the footer follows the agent. Both readings keep their raw windows (percent, window minutes, `resets_at`) plus their time. Reset strings such as `6d 23h` are re-formatted against the clock on every 4-minute refresh (`codexUsageResult`), not fixed at fetch time. No reading of either kind shows `⚠️  codex usage unavailable`, as before.

**When the probe runs**: once when `ib watch` starts polling, then every 8 hours (`CODEX_LIVE_PROBE_INTERVAL_MS`; `stopPolling` clears the timer with the usage timer). It also runs when a reset time of the shown reading has passed, which is the `(now)` case (`passedCodexResets`). This happens at most once per distinct reset time (the dashboard keeps the probed values), so a probe that still reports a passed reset cannot loop. Only one probe runs at a time: a trigger while one is in flight starts nothing, and a passed reset is not marked as probed until it actually probes. A failed probe keeps the previous live reading and adds no warning.

### 6.7 Global Hooks (installed in ~/.claude/settings.json)

These are optional hooks that the user installs globally:

- **Main-path hook** (`ib hooks main-path`): PreToolUse hook on `Bash` matcher that prevents the primary Claude from `cd`-ing into agent worktrees. Only checks Bash `cd` commands — allows Read/Write/Edit to worktree paths. Resolves relative paths via `cwd` from stdin JSON. Exits 0 (allow) or 2 (deny with JSON written to stdout).
- **Intercept-task hook** (`ib hooks intercept-task`): PreToolUse hook on `Task|Agent|TaskCreate|ListAgents|Bash|AskUserQuestion` matcher (global version, enables task/agent/TaskCreate interception, AskUserQuestion denial, and busy-wait Bash denial for all repos). `Bash` is in the matcher so the busy-wait detector fires; ordinary Bash still passes through.
- **Status injection hooks** (`ib hooks inject-status`): Two hooks — a UserPromptSubmit hook (no matcher, `--full --visible`) and a PostToolUse hook (`Bash|Task` matcher, `--if-changed --visible`). Skips injection when CWD is inside an agent worktree. Supports modes: `--full` (complete agent tree), `--brief` (one-liner summary), `--if-changed` (hash-compared, outputs brief only when changed). `--visible` adds a `systemMessage` field for user-visible status line.
- **Session-start hook** (`ib hooks session-start`): SessionStart hook that injects itsybitsy context

Install/uninstall commands modify `~/.claude/settings.json` directly. [^hooks-install-location]

[^hooks-install-location]: **Bash/TS divergence.** The bash `ib hooks install` and `ib hooks install-intercept` write to `.claude/settings.local.json` (per-repo, relative to CWD). The TS implementation writes to `~/.claude/settings.json` (global) — a deliberate change so itsybitsy's safety hooks apply to all Claude sessions, not just ones launched from the project directory.

---

## 7. Configuration

### 7.1 Config File Layering

**[^callout]** The bash reference implementation supports two config files with layered priority: `.ittybitty.json` (project root, highest priority) → `~/.ittybitty.json` (user home) → built-in defaults. The TypeScript reimplementation uses a single `~/.itsybitsy/config.json` file with no per-project configuration.

In the TypeScript implementation, configuration is user-wide only, stored in a single file:

1. **User config**: `~/.itsybitsy/config.json` in the user's home directory
2. **Defaults**: Built-in defaults for each key

For each config key, the first valid value found (user → default) is used.

### 7.2 Config Keys

All keys are read from `~/.itsybitsy/config.json`. If a key is absent or has an invalid type, the built-in default is used.

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `peering.attachments.maxFileMB` | integer | `1024` | MB per file, 0–65536 |
| `peering.attachments.maxMessageMB` | integer | `2048` | MB per message, 0–131072, at least maxFileMB when both are positive |
| `peering.attachments.maxFiles` | integer | `20` | Files per message, 0–100 |
| `maxAgents` | number | `10` | Maximum number of concurrently active agents. Checked at spawn time in `newAgent()` — the count of agent directories that contain a `meta.json` must not exceed this value. |
| `model` | string | `"opus"` | Default Claude model for new agents — the final fallback before `"opus"` for non-coordinator agents. Full resolution order at spawn time (most-specific wins): `--model` CLI flag → `<type>.md` `model` → `_non_coordinator.md` `model` (non-coordinator agents only) → `_all.md` `model` → config `model` (non-coordinator agents only) → `"opus"`. The agent-type layer files all override this config key; a blank `model:` in a layer is skipped (see §2 item 3). Coordinators deliberately skip this fallback — the coordinator agent-type file is authoritative for coordinators. |
| `effort` | string | `"xhigh"` | Default reasoning-effort level for new agents (`low\|medium\|high\|xhigh\|max`) — the final fallback before `"xhigh"` for non-coordinator agents. Resolved by the exact same chain and gating as `model`: `--effort` CLI flag → `<type>.md` `effort` → `_non_coordinator.md` `effort` (non-coordinator agents only) → `_all.md` `effort` → config `effort` (non-coordinator agents only) → `"xhigh"`. Threaded to the CLI as Claude's `--effort <level>` or codex's `model_reasoning_effort` (codex maps `xhigh`/`max` → `high`; see §18). Coordinators skip this fallback for the same reason as `model`. |
| `fps` | number | `10` | TUI screen refresh rate (frames per second) for `ib watch`. |
| `createPullRequests` | boolean | `false` | When `true`, agents are instructed (via their prompt) to create a pull request upon completing their work. |
| `merge.pushAfterMerge` | boolean | `false` | Push a merged `main` or `master` to every remote (§3.4 step 4). The dashboard runs the push in the background after the local merge completes and reports a later push failure. The machine that runs the merge reads its own setting. |
| `allowAgentQuestions` | boolean | `true` | When `false`, the `askQuestion` (`ib ask`) command returns an error, blocking top-level manager agents from posing questions to the user. (`acknowledgeQuestion` is the user-facing command to mark a question answered and does not check this flag.) |
| `autoCompactThreshold` | number | (none) | Context window usage percentage (0–100) above which the watchdog automatically sends `/compact` to the agent's tmux session. When absent (the default), auto-compact is disabled. |
| `externalDiffTool` | string | (none) | External diff viewer command used by the TUI (`ib watch`). Read from `~/.itsybitsy/config.json` at startup via `readConfig()`; written back via `writeConfig()` when changed in the settings dialog. When absent or empty, the diff action is disabled. |
| `hooks.injectStatus` | boolean | `true` | When `false`, the `inject-status` UserPromptSubmit/PostToolUse hook exits immediately without injecting agent status into the Claude context. |
| `hooks.statusVisible` | boolean | `true` | When `true` (and `hooks.injectStatus` is also `true`), the status injection hook also emits a `systemMessage` field so the injected summary appears visibly to the user in the Claude UI. When `false`, status is injected as silent `additionalContext` only. |
| `hooks.injectTimestamp` | boolean | `false` | When `true`, the `inject-timestamp` PostToolUse hook (installed in regular agents only) injects the current wall-clock time into the agent's context after every tool call. When `false` (the default), the hook exits immediately without injecting. See §6.6.1. |
| `repos.cloneRoot` | string | `"~/Developer"` | Root directory for `ib clone` (§9.3) and `ib watch`'s "Clone here" (§20.5). Each repo's `relPath` sent to peers is relative to this root (§20.4). A leading `~` expands to the user's home. A blank value selects the default. |

In `ib watch`, press `h`, then choose **Config** to edit the limits for explicit CLI attachments (`ib send --attach`) and files sent to remote recipients from the dashboard. Local dashboard drag-and-drop uses its own staging rules. MB means MiB. A zero in any field disables all attachments, including empty files. Text messages still work. The sender reads the settings for each attachment request. A remote receiver applies its own live settings before accepting the bodies.

**Deprecated keys**: All permission list keys (and the former `coordinator.model`) have been moved out of `config.json` into agent type layer files:

| Deprecated key | New location |
|---|---|
| `coordinator.model` | `~/.itsybitsy/agent-types/system-coordinator.md` (system coordinator) and `repo-coordinator.md` (per-repo coordinators) frontmatter (`model:` field) |
| `permissions.all.allow/deny` | `~/.itsybitsy/agent-types/_all.md` frontmatter |
| `permissions.repo.allow/deny` | `~/.itsybitsy/agent-types/_non_coordinator.md` frontmatter |
| `permissions.coordinator.allow/deny` | `~/.itsybitsy/agent-types/repo-coordinator.md` frontmatter |
| `permissions.manager.allow/deny` | `~/.itsybitsy/agent-types/manager.md` frontmatter |
| `permissions.worker.allow/deny` | `~/.itsybitsy/agent-types/worker.md` frontmatter |

If any of these keys remain in the config file, a deprecation warning is shown at `ib watch` startup pointing to the correct replacement file.

### 7.3 Permission Resolution

For a given agent, `buildAgentSettings()` constructs `<agent-dir>/repo/.claude/settings.local.json` by merging permissions from four sources. See §2.3 for the full details and exact file paths.

Summary:

1. **`<repo>/.claude/settings.json`** — base project allow list (deny entries NOT inherited)
2. **Hardcoded mandatory** — ib commands, git operations, filesystem inspection, Claude Code tools
3. **`~/.itsybitsy/agent-types/_all.md`** — frontmatter `permissions.allow/deny` applied to ALL agent types
4. **`~/.itsybitsy/agent-types/_non_coordinator.md`** — frontmatter `permissions.allow/deny` applied to every non-coordinator type (skipped for coordinators)
5. **`~/.itsybitsy/agent-types/<type>.md`** — `permissions.allow/deny` from type frontmatter (coordinator-specific permissions live here, in `repo-coordinator.md`)
6. Deduplicate all allow/deny lists

[^perm-quirk]: The bash implementation has a quirk: if `CONFIG_WORKER_ALLOW` is empty, it falls through to `CONFIG_MANAGER_ALLOW` (and `deny` follows suit). The TS implementation intentionally does not replicate this — the new system uses explicit scope-based permissions (all/repo/coordinator) with no fallthrough.

### 7.4 Custom Prompts

Custom prompt files in `.itsybitsy/prompts/`:

| File | Injected into |
|------|--------------|
| `all.md` | All agents (wrapped in `[CUSTOM INSTRUCTIONS]`) |
| `manager.md` | Manager agents (wrapped in `[CUSTOM MANAGER INSTRUCTIONS]`) |
| `worker.md` | Worker agents (wrapped in `[CUSTOM WORKER INSTRUCTIONS]`) |

### 7.5 ib config

`ib config <subcommand>` reads and writes configuration values in `~/.itsybitsy/config.json`. This is the CLI interface for managing the config keys described in §7.2.

**[^callout]** The bash reference implementation supports `--global` / `-g` flag and per-project `.ittybitty.json` files. The TypeScript reimplementation has no per-project config — all operations target `~/.itsybitsy/config.json`. The `--global` flag is not supported.

#### Config File

All subcommands operate on the single user-wide config file:

| File | Description |
|------|-------------|
| `~/.itsybitsy/config.json` | User-wide configuration (only config source) |

Values not set in this file use built-in defaults (§7.2).

#### Subcommands

##### `ib config list`

Lists all known config keys with their current values and sources.

1. Each line shows the key, its effective value, and a source label: `(user)` or `(default)`.
2. **Unset keys**: Keys with no value and no default display as `(unset)`.
3. **All known keys are listed**, including those not present in the config file. The full key list matches `CONFIG_KEYS` in `config.ts`: `maxAgents`, `model`, `createPullRequests`, `merge.pushAfterMerge`, `allowAgentQuestions`, `autoCompactThreshold`, `externalDiffTool`, `hooks.injectStatus`, `hooks.statusVisible`, `coordinator.imessage`, `coordinator.remoteControlName`. (Permission list keys have moved out of `config.json` into agent type layer files — see §2.3. The former `coordinator.model` key now lives in `~/.itsybitsy/agent-types/system-coordinator.md` and `repo-coordinator.md` as `model:`. The system coordinator's Remote Control enablement is the `remoteControl:` field of `system-coordinator.md`, not a config key — see §15.4.)
4. A legend line is printed after the list explaining the source labels.
5. Aliases: `ib config ls` is accepted as an alias for `list`.

##### `ib config get <key>`

Gets the effective value for a single config key.

1. **Key required**: Exits with error if no key is provided. Error output includes the list of available keys.
2. Resolves value from user config file, falling back to built-in default.
3. **Unknown keys**: Exits with error `"Unknown config key: '<key>'"` and prints available keys.
4. **Output**: Prints the value to stdout (no label, no formatting). For array values, outputs the JSON array representation. For unset keys with no default, prints empty string.

##### `ib config set <key> <value>`

Sets a scalar config value.

1. **Key and value required**: Exits with error if either is missing.
2. **Config file creation**: If `~/.itsybitsy/config.json` does not exist, the `~/.itsybitsy/` directory and file are created.
3. **Unknown keys rejected**: Only keys defined in `CONFIG_KEYS` are accepted. Unknown keys produce error `"Unknown config key: '<key>'"`.
4. **Array keys rejected**: No `string[]` keys are currently defined in `CONFIG_KEYS` (permission lists were migrated out in Phase 50 — see §2.3). Historically this rule rejected such keys and directed users to `ib config add` / `ib config remove`; it remains in the schema for future expansion.
5. **Type validation** for known keys:
   - `number` type keys (`maxAgents`, `autoCompactThreshold`): Must be a non-negative integer (`/^[0-9]+$/`). Error: `"'<key>' must be a number, got '<value>'"`.
   - `boolean` type keys (`createPullRequests`, `merge.pushAfterMerge`, `allowAgentQuestions`, `hooks.injectStatus`, `hooks.statusVisible`): Must be `"true"` or `"false"`. Error: `"'<key>' must be true or false, got '<value>'"`.
   - `model`: Must be one of `"sonnet"`, `"opus"`, `"haiku"`. Error: `"'<key>' must be one of: sonnet, opus, haiku"`.
6. **Value encoding**: Integers are stored as JSON numbers. `true`/`false` are stored as JSON booleans. All other values are stored as JSON strings.
7. **Dot notation**: Keys use dot notation to access nested paths (e.g., `hooks.injectStatus` maps to `{"hooks": {"injectStatus": ...}}`).
8. **Output**: On success, prints `"Set <key> = <value>"`.

##### `ib config add <key> <value>`

Adds a value to an array config key, preventing duplicates.

1. **Key and value required**: Exits with error if either is missing. Error output lists the valid array keys.
2. **Array keys only**: No `string[]` keys are currently defined in `CONFIG_KEYS` — all former permission-list keys moved out of `config.json` into agent-type layer files (see §2.3). The command remains in the schema for future expansion; today all keys are rejected with an error directing the user to the appropriate `.md` file.
3. **Config file creation**: If `~/.itsybitsy/config.json` does not exist, the directory and file are created.
4. **Duplicate prevention**: If the value already exists in the array, prints `"Value '<value>' already exists in <key>"` and exits successfully (exit code 0).
5. **Output**: On success, prints `"Added '<value>' to <key>"`.

##### `ib config remove <key> <value>`

Removes a value from an array config key.

1. **Key and value required**: Exits with error if either is missing. Error output lists the valid array keys.
2. **Array keys only**: Same restriction as `add`.
3. **Config file required**: If the config file does not exist, exits with error `"Config file not found: ~/.itsybitsy/config.json"`.
4. **Missing value**: If the value is not in the array, prints `"Value '<value>' not found in <key>"` and exits successfully (exit code 0).
5. **Output**: On success, prints `"Removed '<value>' from <key>"`.

##### `ib config unset <key>`

Removes a key from the config file, reverting it to its built-in default.

1. **Key required**: Exits with error if no key is provided.
2. **Unknown keys rejected**: Only keys defined in `CONFIG_KEYS` are accepted.
3. **Config file required**: If the config file does not exist, exits with error.
4. **Array keys**: For array keys, removes the entire array from the config file (equivalent to reverting to the default `[]`).
5. **Output**: On success, prints `"Unset <key> (reverted to default)"`. If the key was not set, prints `"Key '<key>' is not set"` and exits successfully.

#### Help and Errors

- `ib config` (no subcommand), `ib config -h`, `ib config --help`, or `ib config help` prints full usage with available subcommands, available keys, examples, and value type documentation.
- Unknown subcommands produce: `"Error: Unknown subcommand '<name>'"` with a brief usage hint and pointer to `--help`.
- All error output goes to stderr. All success output goes to stdout.

#### Exit Codes

| Code | Meaning |
|------|---------|
| `0` | Success (including idempotent cases like adding a duplicate or removing a missing value) |
| `1` | Error (missing arguments, validation failure, unknown key, file I/O error) |

---

## 8. Supplementary Behaviors

### 8.1 Agent Address Resolution

Agent operands use exact IDs or nicknames and the qualification and ambiguity rules in §12.3.1.

### 8.2 Agent Logging

All agent events are logged to `<agent-dir>/agent.log` with format:
```
[YYYY-MM-DD HH:MM:SS] message
```

In bash, `log_agent()` also echoes the message to stdout unless called with `--quiet`. The TS `logAgent()` only writes to the file (no stdout echo).

> [^callout] TS `logAgent()` is write-only — no stdout echo. Callers that need visible output handle it separately.

### 8.3 Orphan Detection and Cleanup

After retires, merges and nukes, the system scans for orphaned Claude and `bun test` processes (`scanAndKillOrphans`, `src/agent-lifecycle.ts`):

1. Take one process snapshot and read the available command lines. On macOS an unreadable command line leaves that process out of the scan. Candidates are command lines containing "claude" (the match `pgrep -f claude` made, the bash reference's listing) and `bun test` runs: argv[0]'s basename is `bun` and the first argument is `test`, read from the command line split on whitespace. A claude process whose prompt mentions "bun test" is not a `bun test` run, and a `bash -c "bun test"` wrapper is not either: it exits on its own once its bun child dies.
2. For each candidate, determine its CWD and the CWD directory's inode (macOS: ONE `lsof -a -d cwd -p <pid,pid,...> -Fpin` call for all candidates; Linux: `/proc/<pid>/cwd` per PID). A CWD name lsof printed with an escape (`\` or `^`, e.g. `\xc3\xa9` for a non-ASCII byte under a C locale, `^A` for a control character) is not the real path, so the CWD counts as unknown and neither rule kills the process.
3. Claude rule: if CWD contains `/.itsybitsy/agents/` and the agent directory no longer exists → orphan (`reason=agent-dir-deleted`)
4. `bun test` rule, for a `bun test` candidate the claude rule did not kill: if the CWD directory no longer exists, anywhere on disk → orphan (`reason=bun-test-cwd-deleted`). A CWD path that exists but is not the same directory (a different inode than the one lsof reports, as for an agent re-created under the same name, or not a directory at all) counts as no longer existing (`reason=bun-test-cwd-replaced`). Any other failure to stat the path leaves the process alone.
5. Kill orphans through `terminateProcess` (`label=lifecycle-orphan`): SIGTERM → wait 2s → SIGKILL, since a process spinning in native code may ignore SIGTERM

Once retirement teardown succeeds, `ib retire` reports the agent closed and
exits successfully. If the subsequent orphan scan fails, for example because
the process snapshot is unavailable, the command reports a warning and continues the
team departure notifications and retirement logging.

> [^note] **TypeScript only:** the `bun test` rule. Two `bun test` runs an agent started outlived its teardown and spun at ~98% CPU for days in its deleted worktree; the claude-only listing never saw them.

**Periodic scan in `ib watch`.** [^note] **TypeScript only.** `ib watch` also runs the scan once 5 s after startup (a short buffer so it does not compete with the rest of startup) and then once an hour (`startOrphanScanTimer`, `src/orphan-scan-timer.ts`, started at the end of `startDashboard`), so an orphan no teardown scan saw does not live until the next one. The scan is process-wide, so it runs once per tick, not once per repo. It runs from a timer, never from render; a scan still running when the next is due is skipped; each scan writes one `[orphan-scan] <startup|hourly> scan killed N orphan(s)` line to watch.log, and a failure is logged as `[orphan-scan] ... scan failed: <message>` and never thrown. Both timers are unref'd, so they never keep the process alive, and quitting `ib watch` clears them.

### 8.4 Auto-Compact

Reads Claude transcript JSONL files to determine context window usage percentage. When an agent exceeds the configured threshold (`autoCompactThreshold`), sends `/compact` to the agent's tmux session. In bash, `/compact` is sent in any state except `compacting` (and only if not already sent). A `compactSent` flag prevents duplicate sends; the flag resets when the agent transitions out of `compacting` state.

> [^note] TS restricts auto-compact sends to `running` or `waiting` states only (stricter than bash). TS resets the `compactSent` flag when usage drops below the threshold rather than on state transition out of `compacting`. TS also has a 60-second per-agent cooldown between usage checks (`COMPACT_CHECK_COOLDOWN_MS`); bash checks on every 5-second watchdog poll. See also §8.5 Watchdog for related auto-compact behavior in the watchdog loop.

### 8.5 Watchdog

`ib watchdog <id>` runs as a background loop for a single agent, polling every 5 seconds. Each running agent has one watchdog. ItsyBitsy starts the watchdog with a unique launch ID and stores the desired launch and its owner under `~/.itsybitsy/sealed/watchdogs/`. The watchdog checks the ID and takes an exclusive lifetime lock before servicing the agent. It confirms a live tmux pane and publishes its PID in `meta.transient.json` before marking itself ready. It clears observations from the previous pane when publishing the initial PID. `ib state` shows the live owner's PID, launch ID, and build when the protected record is available.

**State source**: The watchdog reads `state` from `meta.json` (written by the stop hook — see §1.3.1 and §6.2). It does **not** use tmux for primary state detection. For `rate_limited` and `compacting`, the watchdog checks tmux output for those specific patterns only (same minimal tmux parsing that state consumers use — see §1.3 step 3). The rate limit handler also uses tmux to verify dialog dismissal after sending Enter.

**Exit conditions**: Pause and restart invalidate the current launch and wait for its watchdog to shut down. An invalidated watchdog stops accepting new work and holds its lock until work already admitted through the spawn broker and outbox has settled. The watchdog also exits when its worktree is removed (for shared checkouts, when its agent directory is removed), or when its tmux session has been missing for more than ten consecutive seconds. That absence grace is a fallback for unexpected exits. Resume waits for the old owner to release the lock and starts a watchdog for the new launch.

If the old watchdog is still draining when pause or restart reaches its deadline, ItsyBitsy leaves the agent stopped with its worktree and queue intact and reports the pending watchdog. Resume can continue once ownership is released.

The lifetime lock covers one agent and is distinct from the per-queue message-delivery lock (`.outbox.lock`, §4.1.1). The kernel releases the lifetime lock on process exit, including after a crash.

When upgrading from a build that predates watchdog ownership, let the old watchdog processes exit before resuming their agents. The new launch protocol coordinates watchdogs started by builds that support it.

**Outbox drain (single tmux writer)**: [^note] **TypeScript only.** The per-agent watchdog drains the queue used by its agent (`outbox.jsonl`, §4.1.1) and types messages into that agent's tmux session. It drains at the top of every 5 s poll tick (before state handling) AND on an `fs.watch` event on the agent's queue directory (§4.1.1) (debounced ~50 ms) so delivery feels instant. Drain triggers are coalesced (a redundant trigger while one is queued/running is dropped), and against other processes the drain is serialized by the queue’s file lock. The watchdog ALSO makes its own bare keystroke writes — the rate-limit-bypass Enter and the permission auto-accept Enter — which bypass `deliverMessage` and the file lock; those are serialized against the drain by a per-agent **in-process async mutex** (`runSessionExclusive`, keyed by agent id) that wraps both the drain and every bare Enter, so a drain and a bare write can never overlap in either direction (a drain in flight blocks the Enter, and an Enter in flight blocks the drain). If `fs.watch` is unavailable/throws, the watchdog falls back silently to per-tick draining. `POLL_INTERVAL_MS` (state detection cadence) is unchanged. When the watchdog exits (worktree removed, or tmux gone >10 s) it stops the watcher and clears the debounce timer.

**Spawn-request broker (sandboxed spawners)**: **TypeScript only.** The watchdog runs unsandboxed (started by the tmux server), so it also performs `ib new-agent` on behalf of its own SANDBOXED agent, which cannot (nested `sandbox-exec` is refused, the proxy port cannot be bound). A sandboxed `ib new-agent` (kernel check `sandbox_check`, `src/sandbox-detect.ts`) writes `<agentDir>/spawn-requests/<id>.json` — carrying the FULL prompt text, never a file path — fails at once if the watchdog has no fresh heartbeat, and otherwise waits at most 30 s for `<agentDir>/spawn-results/<id>.json`. At the top of every tick, and on an `fs.watch` of the request directory, the watchdog handles queued requests (`processSpawnRequests`, `src/spawn-broker.ts`): each request file is deleted before it is acted on (at-most-once), only allowlisted fields are honored (never `model`, `repo` or `spawnedBy`), the caller's `meta.json` is verified against its sealed record, and `newAgent()` runs with that verified caller (`_trustedCaller`) so every ordinary caller gate applies. The handler is not awaited by the loop (a spawn takes seconds) and at most one runs at a time; a handler error never crashes the watchdog. Unsandboxed callers never use the broker. Details and limitations: SPEC-SANDBOX.md §4C.6.

**Lifecycle-request broker (sandboxed managers)**: **TypeScript only.** The same queue carries `ib retire <id>`, `ib merge <id> [--keep]`, `ib rehire <id>` and `ib resume <id>` for worktree agents with the ItsyBitsy sandbox enabled. Verified sandboxed shared-checkout agents also route `resume` through their watchdog so the handoff can write protected ownership state. Other callers use the direct path. The routed command writes `{v:1, id, op, target, keep?, resolveAddress?}` to `<agentDir>/spawn-requests/<id>.json` and waits at most 100 s for the result (`src/lifecycle-broker.ts`). The watchdog verifies the requester against its sealed record, resolves an active target by its directory entry inside the requester's own repo (the `id` in a `meta.json` alone identifies nothing), refuses a target that is the requester itself, applies the PreToolUse hook's manager-or-spawner rule itself (`checkManagerCommandAccess`, including the coordinator authority of §12.2 — the hook cannot be the only gate, since a sandboxed agent can write a request file without running `ib`), and runs the normal command. The rule is given the verified meta and no unsealed field of the requester's `meta.json` is trusted; the TARGET's `manager` / `spawned_by` are still the target's own word. A merge is aimed at the requester's own worktree (`<agentDir>/repo`, checked once to be a real directory) with agent (`--ff-only`) semantics (§3.1); neither the request nor `meta.worktree` can choose the directory. A rehire is authorized from, and searches, the requester's repo archive only. Because a sandboxed worktree agent cannot read `.itsybitsy/archive`, the hook rule leaves `ib rehire` of a non-active target undecided in that one case and the watchdog's check is the gate. Details and limitations: SPEC-SANDBOX.md §4C.7.

**Ask-request broker (sandboxed agents)**: **TypeScript only.** The same queue carries `ib ask` (§4.2) for a sandboxed worktree agent, whose profile does not grant `.itsybitsy/user-questions.json`. The same callers are routed as for a lifecycle command, and every other caller asks directly as before. The routed command writes `{v:1, id, op:"ask", question}` to `<agentDir>/spawn-requests/<id>.json` and waits at most 30 s for the result (`src/ask-broker.ts`). The request carries the question text only: it cannot name an agent, a repo or a file, and it cannot mark a harness question. The watchdog verifies the requester against its sealed record and runs the normal `askQuestion()` with its OWN agent id, so the top-level rule, the `allowAgentQuestions` check, the log line and the notifications apply unchanged. Details and limitations: SPEC-SANDBOX.md §4C.8.

**Send-request broker (sandboxed agents)**: **TypeScript only.** The same queue carries `ib send` (§4.1) for a sandboxed worktree agent. Its profile grants `.itsybitsy/agents` of its own repo only, so a target in another repo cannot be resolved (writing an agent's outbox is allowed). It could not reach `@system` at all (the coordinator's outbox is in `~/.itsybitsy/` itself, and `tmux` is denied to a non-spawner); through the broker it now can, as an unsandboxed agent can, labelled `[sent by agent <id>]`. The same callers are routed as for a lifecycle command, and every other caller sends directly as before. The routed command reads the message (inline, `-f <path>` or stdin) inside the sandbox, writes `{v:1, id, op:"send", target, message}` to `<agentDir>/spawn-requests/<id>.json` and waits at most 30 s for the result (`src/send-broker.ts`). The request cannot name a sender, a directory or a file. The watchdog verifies the requester against its sealed record, resolves the target with the normal resolver (every form of §4.1 and §12.3.1; `@coordinator` is the requester's repo coordinator), and sends with the normal `sendMessage`, team fan-out or `sendToSystemCoordinator` as its OWN agent. For an explicit local attachment, `op:"local-attachment-send"` carries a manifest and client PID. The watchdog verifies numbered files from the protected request directory (§4.1.2). Message text never supplies a path for it to open. For ordinary text sends, when the watchdog has no fresh heartbeat or predates the broker, the command sends directly as before; once a current watchdog has taken the request, a timeout or failure is reported and the message is not sent again. Details and limitations: SPEC-SANDBOX.md §4C.9.

**Auto-retire (scheduled tasks)**: **TypeScript only.** On a `complete` tick, the watchdog retires an agent whose meta.json has `auto_retire: true`, once `complete` has stood for 5 s. It runs `ib retire <id> --force` as a detached process, at most once per complete episode, before the rest of the `complete` handling below. See §21.3.

**State resolution per tick**: The watchdog resolves the agent's effective state on each 5-second tick using the same resolution order as consumers (§1.3):
1. No tmux session → `stopped` (or `creating` if within grace period)
2. Tmux "Compacting conversation" in the last 10 logical lines → `compacting`
3. Claude limit patterns in the last 12 logical lines or the current Gemini individual-quota screen (§1.3) → `rate_limited`
4. Stored `meta.state === "waiting"` AND tmux shows a live background task (Claude footer marker or Gemini task section; §19.7) → `running` (see §8.5.1). Scoped strictly to `waiting` — not applied to `complete` or `running`.
5. Read `state` from meta.json → `running`, `waiting`, or `complete`

**Monitoring behaviors by state:**

| State | Action |
|-------|--------|
| `waiting` | Increment waiting counter unless (a) this tick's tmux capture shows background shells OR (b) the agent has at least one direct child with `meta.state === "running"` OR `isRecentlyCreated(created_epoch)` — in which case suppress BOTH `notifyManager` AND `notifySpawner` and pause the counter (neither increment nor reset; `notifyInterval` is preserved). Otherwise, when counter reaches the notification threshold, send "[watchdog]: Your subtask <id> recently started waiting for input (reminder X/5)" to the manager and any distinct recorded spawner. An accepted delivery advances the shared reminder schedule. The Claude Stop hook attempts its initial waiting notice immediately, subject to recipient quota suppression. The native Gemini Stop hook records the waiting state, and its first notice follows the watchdog schedule; watchdog reminders then use exponential backoff at 4, 8, 16, 32, and 64 minutes between notices. After that single 64-minute interval, `MAX_MANAGER_NOTIFICATIONS` (5) has been reached and the watchdog goes silent for that waiting episode. Each reminder carries an `(reminder X/5)` counter, and the count resets when the agent leaves the backoff states. See §8.5.1. No reminders while an owner's `ib ack` covers this `waiting` state; the schedule restarts when the ack goes (§8.5.2). |
| `complete` | Reset waiting counter and notification interval. The watchdog notifies the manager (or spawner) "[watchdog]: Your subtask <id> recently completed" as a **delayed fallback**: only after the agent has been continuously in `complete` state for `COMPLETE_FALLBACK_DELAY_TICKS` (30s; 6 polls). This is a safety-net for a missed or undelivered agent-status Stop-hook "just completed" — which fires immediately on completion (see the §8 Stop-hook "Actions by state" table / hooks) — rather than a duplicate of it. In the common case an active manager reacts to the hook's "just completed" (ib merge / ib retire / ib send) within that window, moving the child off `complete`, so the redundant watchdog notification never fires. A dedicated per-agent `completeCounter` times the delay (the waiting counter can't be reused — `complete` is not a backoff state, so that counter is reset every complete tick). The one-shot `completionNotified` flag then prevents duplicate notifications; both the flag and `completeCounter` reset if the agent returns to `running`, and `completeCounter` also resets on a fresh entry into `complete`. No fallback while an owner's `ib ack` covers this `complete` state; both reset when the ack goes (§8.5.2). |
| `rate_limited` | Gemini waits for the quota screen to clear. For Claude, attempt to bypass the rate limit dialog (3-attempt retry loop with 2s sleeps between attempts; checks tmux output for rate limit patterns after each Enter to verify dismissal). Then read Claude plan usage (§6.6.2: each window combined across all agents' statusline records) and decide on the nudge "[watchdog]: Usage has refreshed (<readings>). Please continue your task." `<readings>` names each window, such as `session 3%, weekly 30%`, and leaves out a session window that has ended; the parentheses are dropped when there is nothing to show. (1) A window at 100% gives no nudge. (2) Otherwise, a window whose reading fell at least 5 points (`RESET_MIN_FALL_PCT`) during the episode is taken to have reset, so the nudge goes out right away. Smaller falls are not resets: the combined reading is the newest report (§6.6.2), and it can dip a point when sessions write adjacent values out of order or a same-second tie is averaged. A window past its `resets_at` reads as 0% by the clock alone, and a manual limit reset lowers the newest report of the window, so this covers both windows and both kinds of reset, and does not need the reading to have reached 100%. A manual reset keeps `resets_at`, so it lowers the reading only once some session reports after it; if every session is stopped at the limit, the reading stays at 100%, rule (1) blocks, and nothing recovers until the user prompts a session. Tearing down the agent that held the newest report can also lower the reading, which costs one false nudge, and the real reset still nudges later. (3) Otherwise the reading does not explain the stop: Opus, Sonnet and Fable limits have no window in it, and limit text in the pane can set the state with no limit in force. If the reading looks clear (session below 5%, or weekly alone with no 5-hour window on any record), nudges follow `RATE_LIMIT_NUDGE_BACKOFF_MS`: 1m, 2m, 5m, 10m, 20m, 40m, then hourly. A session reading of 5% or more with no reset seen, or no reading of either window, gives no nudge. A nudge of either kind advances the schedule, restarts the gap, restarts the comparison from that reading, and clears the bypass flag, so the next tick re-runs the bypass loop. A nudge usually leaves `rate_limited` for a moment, so once a nudge has gone out, the schedule starts over only on a tick outside the state at or after the time the next nudge would have been due. Before the first nudge, any tick outside the state starts it over. Any tick outside the state also forgets the readings seen so far, so a reading only counts as having fallen against readings taken since the last nudge or since the agent last entered `rate_limited`. Reset waiting counter and notification interval. |
| `running` | Reset waiting counter, notification interval, and `rateLimitBypassed` flag. Clear the completion flag (`completionNotified`) and the complete-state fallback counter (`completeCounter`) if previously set, so a later completion re-arms the 30s delay from scratch. The auto-retire attempt is not touched: it is keyed to the attempted complete's `state_updated_at`, so a later completion is a new auto-retire episode whether or not a tick saw `running` (§21.3). |
| `creating` | Treat as running — reset waiting counter, notification interval, and `rateLimitBypassed` flag. |
| `compacting` | Reset waiting counter, notification interval, and `rateLimitBypassed` flag. Wait for completion. |
| `stopped` | Reset waiting counter and notification interval. |

> **`unknown` state removed**: The old `unknown` handler (exponential backoff + debug capture) is no longer needed. With deterministic state tracking, agents always have a known state. If meta.json has no `state` field (legacy agent), it is treated as `running`.

**Auto-compact**: If `autoCompactThreshold` is configured, the watchdog also checks the agent's context window usage on each poll. When usage exceeds the threshold and the agent is not currently compacting, sends `/compact` to the agent's tmux session. The compact flag resets when the agent transitions out of `compacting` state.

> [^callout] TS watchdog auto-compact only runs for agents in `running` or `waiting` states (not any non-compacting state) and enforces a 60-second per-agent cooldown between checks (`COMPACT_CHECK_COOLDOWN_MS`). The compact flag reset behavior differs: TS resets when usage drops below threshold (in `checkAndCompact`), not on state transition out of compacting. See also §8.4 callout.

**Quiet mode** (`--quiet`): Allows monitoring agents without managers. All notifications are logged but not sent.

> [^callout] TS has no `--quiet` mode; a managerless agent with a recorded spawner sends watchdog notices to that spawner. For a primary or human spawn with neither owner field set, waiting reminders appear in the operator’s `watch.log`. The primary status context and dashboard continue to show the agent’s state. The per-agent TS watchdog adds a tmux session grace period (10s) as an additional exit condition not present in bash.

**Codex shell completion.** After a live Codex-backed agent ends a turn and enters `waiting` or `complete`, its watchdog checks the rollout reported by the SessionStart hook. A recorded shell exit between turns queues a wakeup through its outbox, even if the shell started in an earlier turn. One notice includes the session IDs and available exit codes for the shells that finish before it is sent. Delivery waits for an empty Codex composer in the verified pane and drops the notice if the agent has already moved on. The watcher reads a bounded tail from the verified session in the configured Codex store. It uses the command-completion records verified with Codex CLI 0.174.0 in paginated history mode. Legacy history omits these records.

### 8.5.1 Work-in-flight suppression

We suppress upward notification of a waiting agent when that agent has work in flight. "Work in flight" means one of:
1. **Direct background shell** — the agent's own tmux footer shows Claude's `· N shell(s)` segment or legacy `⏵⏵.*·\s\d+\s` (e.g., `⏵⏵ accept edits on · 1 shell`), or Gemini's live timestamped task section below the input box (§19.7), OR
2. **Direct active child** — the agent has at least one immediate child (`meta.manager === parentId`) whose `meta.state === "running"` OR which is within the `isRecentlyCreated` grace period (i.e., still `creating`).

"Transitive" suppression is bounded to this one-level walk. We do NOT recurse into grandchildren to determine a parent's suppression status; the `running`/`creating` check on direct children is sufficient because each layer's watchdog independently applies this guard. If a grandchild is running, the child-manager will have its own direct active child and suppress its own notification; that upward silence propagates naturally without the parent ever needing to look past its immediate children. Critically, `waiting` and `complete` children are **not** "work in flight" — the top of a parked chain must still be told, and `complete` children need user merge/retire.

### 8.5.2 Acknowledging an agent (`ib ack`)

`ib ack <agent-id>` lets a manager or spawner silence automatic notices about a `waiting` or `complete` agent while a human reviews it. A repo coordinator may also target any agent in its repository. The system coordinator may target any agent in any registered repository. Scheduled auto-retirement still applies (§21).

With no agent id, `ib ack` resolves the caller once and acknowledges eligible agents the caller manages or spawned in the current repository. The system coordinator searches all registered repositories for its own spawns. Primary Claude and human shells acknowledge unowned top-level agents in the current repository. Each target must be active and have a stored state of `waiting` or `complete`. Bulk acknowledgement rechecks the state and the manager or spawner relationship under the agent’s metadata lock. Other states are skipped, as are children whose state or manager changes before the locked check; no children is a successful no-op. Already acknowledged children remain unchanged. Each eligible child is attempted; read or write failures are reported with a nonzero exit status, while successful acknowledgements are kept.

- **Ownership.** The child's manager belongs to the same repository as the child. A recorded spawner is identified by its agent ID and repository, including the stable repo-coordinator sentinel, or by the system coordinator's `@system` identity. Repo-wide authority requires the repo coordinator’s shared checkout record and verified live process ancestry. For local commands, the system coordinator proves its identity through the registered tmux pane. On the account’s default tmux server, the original launch pane and Claude process ancestry also identify a coordinator that predates registration. Primary Claude and human shells may acknowledge a top-level agent that has neither a manager nor a recorded spawner. Targeted acknowledgements check the same relationship in the PreToolUse hook and inside the CLI's metadata lock. An unverifiable caller is refused.
- **Agent caller verification.** A registered Git worktree can prove the caller's identity through its backlink. When the resolver needs process ancestry, it checks the caller against the recorded agent PID and start epoch using the shared resolver (§1.1).
- **Record.** The child's `ack` stores its current `state`, owner `by`, and epoch seconds `at`. A repository-backed spawner also records `spawner_repo` to distinguish identical IDs in different repositories. When authorization comes from coordinator scope, `by` holds the stable coordinator ID and `coordinator_repo` holds the repository path (or null for `@system`). A primary acknowledgement records `@primary`. Repeating a current acknowledgement preserves the original record.
- **Validity.** `currentAck` checks the child's state and the ownership recorded in the ack. Changing managers invalidates a manager acknowledgement. A spawner acknowledgement remains current while its provenance and the state still match. A coordinator-scope acknowledgement covers the episode across changes of manager or spawner, within the recorded scope.
- **Invalidation**: `writeAgentState` removes `ack` in the same locked write when the stored state changes (§1.3.1). A `waiting → running → waiting` change between two watchdog polls therefore leaves no ack. A Stop hook that writes the same state again keeps it. A prompt to the agent — a human typing in the pane, or `ib send` — also ends it: the UserPromptSubmit hook of Claude and of codex writes `running` (§6.6), including over `complete`. agy's PreInvocation hook writes `running` at the start of every turn.
- **Stop hook** (§6.2): when a current ack covers the state the hook just wrote, the `notify_manager` for `waiting` or `complete` is not sent, and a line goes to the child's `agent.log`. The commit reminder is not affected.
- **Watchdog** (§8.5): `handleWaiting` and `handleComplete` read the ack from meta.json on each tick (so it survives a watchdog restart), and send nothing while it covers the current state. When a tick finds that an ack the watchdog saw before is gone, a new episode started, maybe between two polls. The watchdog then restarts that episode's schedule: reminders from `1/5` at the first interval, and the 30 s complete fallback. Until an ack is written, timings do not change. There is no ack for `unknown`.
- **Queued notices**: an ack stops notices created after it. A notice already in a recipient's outbox is delivered as usual.
- **Manager completion**: an acknowledged child is still unfinished (§2.5). The manager is told to end its turn with `WAITING`.
- **Sandbox**: `ib ack` reads the registry and `<repo>/.itsybitsy/agents`, and writes only in the child's agent directory (`meta.json`, its lock and temp file, `agent.log`). A spawner's kernel profile grants write on `<repo>/.itsybitsy/agents`, and it needs neither the main repo root nor the archive, so a sandboxed manager runs it directly, without the watchdog broker. The opt-in live test in `src/ib-ack.test.ts` (`IB_LIVE_ACK=1`) runs the compiled `ib ack` under a real manager profile.
- **Dashboard**: not changed.

### 8.6 Root Repo Resolution

When running from a worktree, the root repository is found via:

1. `git rev-parse --git-common-dir` to find the shared `.git` directory
2. If the result is `.git` or matches `--git-dir`, we're in the main repo → use `--show-toplevel`
3. Otherwise, go up one directory from the common dir to find the root

Both bash and TS resolve relative `common_dir` paths to absolute before taking the parent directory. Bash uses `cd "$root_path" && pwd`; TS uses `resolve(repoPath, commonDir)` then `dirname()`. This ensures a correct absolute path regardless of worktree layout or relative `--git-common-dir` output.

### 8.7 Dashboard Reassign

Press `r` on an agent in `ib watch` and choose a parent from the same repo or select **(No parent - make root)** to make the agent top-level. The picker passes the selected Agent and the chosen parent's literal ID, or `null`, to `reassignAgent`.

The picker excludes the agent itself, its descendants, workers, and archived agents. Its descendants are the agents whose `meta.manager` chain reaches it, through hidden repo coordinators and with a cycle guard: the ones `reassignAgent` refuses as a cycle, whatever the tree draws (in a manager cycle, every other member). The picker decides them in one pass over the agents, looking up each agent's manager at most once, so it opens at once however deep the chains are. Before writing the change, `reassignAgent` checks the records in the selected agent's repo. It rejects missing records, self-assignment, cycles, an ineligible parent, and selecting the current parent again.

On success it updates `meta.manager`, logs the change, and sends best-effort notices to the agent and its old and new parents in the same repo.

On a remote agent (§20.4 "Remote nickname, nuke and reassign") the picker's candidates come from the agent's machine, by the same rule over that machine's own tree; a machine whose remote reads are at their caps answers `busy, try again`, which is the notice. The chosen manager is checked again there, against its agents directory, immediately before `reassignAgent`, so a parent that changed while the picker was open is refused.

### 8.8 Post-Create-Agent Hook

Bash runs `.ittybitty/hooks/post-create-agent` in the background after agent creation, appending its stdout/stderr to `agent.log`. itsybitsy does not implement this hook — it is considered legacy and unused.

### 8.9 Agent Prompt Summary

When a new agent is created, itsybitsy generates a short summary of the agent's prompt using `claude -p` with the `claude-haiku-4-5` model. This runs in the background (fire-and-forget) immediately after agent creation and does not block the creation flow.

**Generation:**
- Command: `claude -p "Summarize the following agent task in 30-40 words:\n\n{prompt}" --model claude-haiku-4-5-20251001`
- Output is trimmed and stored in `meta.json` as `summary`
- If generation fails (claude not on PATH, API error, timeout), `summary` is left unset — no error is surfaced

**Storage:** `meta.json` gains a new optional field:
```json
{ "summary": "Short human-readable description of the agent's task (~30-40 words)" }
```

**Display:** The TUI dashboard (`ib watch`) shows `summary` in the agent list instead of the raw prompt. If `summary` is not yet set (generation still in progress or failed), the prompt is used as fallback. This is an itsybitsy-only feature — bash `ib` has no equivalent.

### 8.10 TUI Dashboard Navigation

The `ib watch` TUI supports the following keyboard navigation for the agent tree:

**Row-by-row navigation (`j`/`k` or arrow keys):** Moves one entry at a time through the flat list (repo headers and agents alike).

**Repo-jump navigation (`J`/`K` — Shift+j/k):** Jumps to the next or previous repo boundary. Behavior depends on what is currently selected:

- **Repo header selected**: `J` moves to the next repo header; `K` moves to the previous repo header. Wraps around.
- **Agent selected**: `J` jumps to the first agent of the next repo that has agents, skipping any repos with no agents. `K` jumps to the last agent of the previous repo that has agents, skipping any repos with no agents. The selection always stays on an agent — repos with no visible agents are skipped entirely. Wraps around.

**Right pane modes (`p`/`n`):** `p` steps forward and `n` backward through the modes PROXY LOG, WATCHDOG LOG, AGENT LOG, INITIAL PROMPT, DENIALS, TREE, ERRORS, DIFF, QUESTIONS, STATUS, REPO, wrapping around (REPO is always skipped; ERRORS and QUESTIONS are skipped when empty). The dashboard starts on AGENT LOG, so `n` reaches WATCHDOG LOG then PROXY LOG and `p` reaches INITIAL PROMPT. The three log modes show the tail of the selected agent's `agent.log`, `watchdog.log` and `sandbox-proxy.log` respectively — bottom-anchored, word-wrapped, each with its own cached content — and name the file when it is missing (`No sandbox-proxy.log found` is normal when the sandbox is off). All three reload on selection change, scroll and resize; WATCHDOG LOG and PROXY LOG also pick up new lines while they are shown.

Where `;` and `l` scroll a pane, their shifted forms jump as far as the pane can scroll in the same direction. In a transcript, `Shift+;` (`:`) shows the oldest available output and `Shift+L` returns to the live tail. In a split view the shortcut moves both scrollable panes, each to its own limit.

Jumping to the oldest local log entry takes a snapshot. New entries appear when scrolling returns to the tail, so appends preserve the reader's place while browsing. On a peer, the oldest-output jump asks for the largest capture or log window allowed by §20.4. Ordinary scrolls continue from the displayed position.

### 8.11 Repo Info Panel

When a repo header is selected, the dashboard auto-switches the pane mode to **REPO** (a full-width mode in `FULL_WIDTH_MODES` — see §8.13). REPO mode renders across the entire main area at `mainWidth` (the same width the system coordinator and per-repo coordinators use — see §13.8), not just the right pane. The previous pane mode is saved; selecting an agent or coordinator afterward restores it. If the saved mode would render empty content (ERRORS with no errors, QUESTIONS with no questions), it falls back to AGENT LOG instead. REPO mode is skipped during `p`/`n` pane cycling, so the only way to reach it is via repo-header selection.

The repo info content shown in REPO mode (and in the sidebar info panel below the agent tree) always includes:

- **Repo name** with a disclosure triangle (▾ if it has agents, ▸ if empty)
- **Path** — always shown, even when the repo has no agents. The path is rendered as a terminal **OSC 8 hyperlink** using the `file://` scheme (e.g., `\x1b]8;;file:///Users/me/project\x07/Users/me/project\x1b]8;;\x07`), making it clickable in terminals that support OSC 8 (Ghostty, iTerm2, etc.). Clicking opens the path in Finder. Special characters in the path (`%`, space, `#`, `?`) are percent-encoded in the URI portion; the display text shows the raw path.
- **Agent count** and per-state breakdown (e.g., `running: 2`, `waiting: 1`)

A local repo also shows **Main:**, the full (never abbreviated) commit hash of its local `main` branch, below the path. It is read with `git rev-parse --verify --quiet refs/heads/main^{commit}` on selection and every 3 seconds while the header stays selected. The row is omitted until the first answer and when the repo has no `main`. The sidebar info panel wraps the hash under its label when the two do not fit on one line. A remote repo header does not show it.

The path is sourced from the `repoPath` field on the `repo-header` FlatEntry, which is always available regardless of whether agents exist.

**OSC 8 truncation safety:** Because `truncateToWidth` may drop the closing OSC 8 sequence when truncating long lines, all lines in the non-wrapping render branch pass through `closeOsc8()`, which detects unclosed hyperlinks and either appends the close tag or strips partial OSC sequences left by mid-URI truncation. The wrapping render branch (AGENT LOG, WATCHDOG LOG, PROXY LOG, QUESTIONS, etc.) also applies this fix.

### 8.12 Ghostty Integration

Two keybindings open a new Ghostty terminal window. They split responsibility along "open the directory" vs. "attach to the Claude tmux session". The system coordinator has no worktree directory, so `G` and `C` collapse to the same behavior when it is selected — both attach to the `ib-coordinator` tmux session.

**`G` — open the repo / worktree directory**

- **Agent selected**: Opens Ghostty with a fresh login shell in the agent's worktree directory (`cd <worktree> && exec bash -l`). If the worktree path doesn't exist or isn't a directory (e.g., the worktree was removed or `worktree: false`), falls back to `agent.repoPath`. The `w` keybinding (open the same directory in Finder) uses the identical fallback rule, so `G` and `w` resolve to the same path for any given agent.
- **Repo header selected (no agent)**: Opens Ghostty with a fresh login shell in the repo's directory.
- **System coordinator selected**: Opens Ghostty attached to the `ib-coordinator` tmux session.
- **Nothing selected**: Shows a notice ("No agent or repo selected").

**`C` — open the Claude tmux session**

- **Agent selected**: Opens Ghostty attached to the agent's tmux session (`tmux attach -t <session>`). The tmux `window-size` option is set to `latest` so the pane resizes to match Ghostty's dimensions. Requires the agent to have an active tmux session.
- **Repo header selected (no agent)**: Opens Ghostty attached to the per-repo coordinator's tmux session if one exists. If the repo has no coordinator, shows a notice ("No coordinator tmux for this repo"). This parallels `G`'s repo-header behavior, which opens the repo's directory.
- **System coordinator selected**: Opens Ghostty attached to the `ib-coordinator` tmux session.
- **Nothing selected**: Shows a notice ("No agent selected").

Both paths validate their inputs (tmux session names against `/^[\w-]+$/`; directory paths against control characters and DEL) before spawning Ghostty. The spawn uses array-based `Bun.spawn` (no shell interpolation) with `stdio: ["ignore", "ignore", "ignore"]` and `proc.unref()` to detach from the parent process.

### 8.13 REPO Pane Mode

The REPO pane mode displays repo-level action hints — available `ib` commands for the selected repository. It is a full-width, top-anchored pane mode (like DIFF, ERRORS, QUESTIONS). REPO mode activates automatically when a repo header is selected in the agent tree, and restores the previous pane mode when an agent is selected. It is skipped during `p`/`n` pane cycling.

### 8.14 `ib watch` Crash Records

`ib watch` writes its diagnostics to `~/.itsybitsy/watch.log` (`IB_WATCH_LOG_PATH` overrides the path), because the TUI hides stderr. Three kinds of entry say how a run ended:

- **`[crash]`**: `launchDashboard` installs `uncaughtException` and `unhandledRejection` handlers before its first `await`. No other command installs them, so hooks and the rest of the CLI keep Bun's default handling. A handler writes one entry synchronously, since the process is about to die: `[crash] ib watch died: <event> (pid N, uptime Ns)`, then the thrown value's `util.inspect` form (`inspect(value, { depth: 4 })`), indented. For an `Error` that is the full stack plus its own fields (such as `code`) and its `[cause]` chain. It is not Bun's own error printer, which adds a source excerpt, and it differs from what `main()` prints to stderr for a startup failure. Telegram bot tokens are redacted from the text (`bot<id>:<secret>` becomes `bot<redacted>`): a fetch error's own fields include the request URL, which carries the token. The handler then runs the synchronous terminal steps of a quit: it stops the TUI, clears the title, turns off mouse reporting and clears the screen. It prints the same text to stderr, where Bun would have printed the error, and exits 1. When the terminal output is the dedicated writer and fd 1 and fd 2 are TTYs with the same identity, the text is queued on the writer after those teardown writes instead (§8.16). That choice is made once during startup, after the exit drain is installed; a crash before then writes to stderr directly. The asynchronous rest of a quit, including the `coordinator.refs` release, is skipped, as it was before. A crash never becomes keep-running. A startup failure, an error from anything `launchDashboard` awaits before the dashboard is up (the machine name, the registry, the coordinator, agent types, config, the watcher's first scan), is a rejection `main()` handles, not one the handlers see. `launchDashboard` writes the same entry with the event `startup` and rethrows it, and `main()` prints it and exits 1 as before. That print goes straight to stderr even for a failure after `tui.start()` (the watcher's first scan), so on a terminal that is not reading it can block.
- **`[exit]`**: every JS-level exit writes one line from the process `exit` event: `[exit] ib watch exiting with code N[, <reason>] (pid N, uptime N.Ns)`. The reason is `quit via Ctrl+C` or `quit via ib bounce` after an orderly quit began, or `crashed (<event>)` after a `[crash]` entry. A handled `SIGTERM`, `SIGHUP` or `SIGINT` (exit 143, 129, 130) or any other `process.exit` has no reason, with one exception. A SIGTERM or SIGHUP that arrives during a quit's shutdown keeps the quit's reason, with code 143 or 129, so a nonzero code with `quit via …` is an interrupted shutdown (§8.16). Code 0 with `quit via …` means the shutdown ended, not that every step succeeded.
- **`[bounce.sh]`**: under `bounce.sh` (§12.1.2), after each run it appends `<UTC time> [bounce.sh] ib watch exited with status N` to the same file. Every status above 128 is labelled as death by signal N−128, for example `status 133 (signal 5, SIGTRAP)`, which is how a Bun panic ends on Apple Silicon. That includes `ib watch`'s own exits 129, 130 and 143 after a handled signal; the `[exit]` line tells those apart.

A `[bounce.sh]` status with no `[exit]` line before it, in watch.log or the rotated `watch.log.1` and `watch.log.2` (check those first), suggests the run ended without running JS exit handlers. Appends to watch.log ignore errors, so a missing line is evidence, not proof. Such an end can be:
- a Bun panic, including a native segfault that Bun catches, for example inside the `@number0/iroh` napi addon. Bun prints a panic line to stderr and ends the process with Zig's `@trap()`. On Apple Silicon that is a `brk` instruction, so the process dies with `SIGTRAP` (133), never `SIGSEGV` (measured on arm64 macOS, Bun 1.3.14, with `ib`'s build flags). On Intel it is `ud2`, so `SIGILL` (132) is expected there (not measured). A panic on the main thread prints `panic(main thread): …`. A panic on any other thread prints `panic: Segmentation fault at address …`, and that is the likely form for an iroh crash, since the addon does its native work on tokio threads. Both are followed by `oh no: Bun has crashed`, the stable marker to search `watch-stderr.log` for;
- a native `abort()` that Bun does not intercept: `SIGABRT` (134), possibly with nothing printed;
- an outside `SIGKILL` (137): macOS ending the process for memory, Force Quit, or `kill -9`;
- a signal `ib watch` was not handling at that moment;
- a failure before `launchDashboard` installed the handlers, such as `tmux` missing from `PATH` or an error loading a module, usually with a low status such as 1.

The decoded signal or status, together with `~/.itsybitsy/watch-stderr.log`, tells which. That file is where `bounce.sh` keeps a copy of `ib watch`'s stderr, so a panic message or an early error is there. The script appends to that file through `tee -i`, so stderr still shows on the terminal, and writes a `===== <UTC time> bounce.sh launching ib watch =====` line before each launch. Before a launch, a file over 2 MB moves to `watch-stderr.log.1`, replacing it.

Teeing stderr changes `ib watch` in one way: crash text goes straight to fd 2 (`tee`'s pipe), not through the terminal writer (§8.16), so it can reach the terminal ahead of pending restores. Otherwise it does not change `ib watch`:
- `ib watch` reads `process.stderr.isTTY` only in the remote-start caller check (§20.4), and that check also accepts a TTY stdout.
- pi-tui draws only to the terminal stdout is on (through its own fd on that terminal's device node, §8.16), never to stderr.
- No long-lived helper inherits `ib watch`'s stderr. Watchdogs start through the tmux server, the tmux server detaches its stdio, and the sandbox collector and proxy get explicit descriptors.
- Short-lived children that inherit stderr still print to the terminal through `tee`.
- The process substitution keeps `./ib watch` a direct child of `bounce.sh`, which `ib bounce` requires.
- `tee` ignores `SIGINT`, so a Ctrl-C during shutdown, which `ib watch` ignores, cannot kill `tee` and leave `ib watch` writing to a closed pipe. Bash already starts a process substitution with `SIGINT` ignored when job control is off, as in a script; `tee -i` makes that explicit.

### 8.15 macOS System Events in watch.log

On macOS, `ib watch` logs what the machine does, so a peer disconnect or a "Not logged in" can be lined up with a sleep, a display sleep or a locked keychain. The lines go to `watch.log` with its usual UTC timestamp and the prefix `system: ` (`src/system-events.ts`). They are logging only: nothing reacts to them.

Source: one helper process, `osascript -l JavaScript` running a JXA script through the ObjC bridge, started after config is read and killed by `quitDashboard`. It needs no compiled binary and no TCC permission. It exits on EOF on its stdin, a pipe `ib watch` holds, so it also dies with `ib watch` after a crash or `SIGKILL`. `log stream` was not used: one stream costs about 2–28% CPU depending on host load (`docs/SANDBOX-SHARED-COLLECTOR.md` §8), too much for a second one running all the time.

| Line after `system: ` | Source |
|---|---|
| `will sleep` / `woke` / `woke (slept ~65s)` | NSWorkspace will sleep / did wake. The length appears only when this run saw the `will sleep`. |
| `display sleep` / `display wake` | NSWorkspace screens did sleep / did wake |
| `screen locked` / `screen unlocked` | distributed `com.apple.screenIsLocked` / `com.apple.screenIsUnlocked` |
| `screensaver started` / `screensaver stopped` | distributed `com.apple.screensaver.didstart` / `didstop` |
| `session inactive` / `session active` | NSWorkspace session resigned / became active (fast user switching) |
| `power off requested` | NSWorkspace will power off: logout, restart and shutdown look the same |
| `keychain at start: <state>`, then `keychain locked` / `keychain unlocked` | the default keychain's `SecKeychainGetStatus`, polled every 10 s; it never prompts. `<state>` can also be `unknown`. |
| `listening` | the helper started |
| `listener stopped (exit N): <stderr>` / `listener failed to start: …` | the helper died or could not start; it is not restarted |
| `power assertions (<when>) unavailable: …` / `pmset log unavailable: …` | a `pmset` run failed or timed out (15 s). A failed `pmset -g batt` writes no line; the snapshot just has no `; power: …`. |
| `power assertions (<when>): …` | `pmset -g assertions` and `pmset -g batt` summarised in one line, at start, display sleep, display wake and wake: the non-zero system-wide counts, each holder grouped by process and type with its count and longest age (is `caffeinate` still held), the kernel assertions and idle sleep preventers, and the power source with the battery charge. `<when>` names the event because the line lands when pmset finishes. |
| `pmset: <entry>` | after each wake, the `Sleep`, `Wake` and `DarkWake` entries `pmset -g log` gained since start or the last read, with their own local timestamps: the sleep reason (`'Idle Sleep'`, `'Clamshell Sleep'`, `'Low Power Sleep'`, maintenance), each dark wake, and the wake cause. At most 40: past that, the first entry (the `Sleep` with the real reason; after a dark wake every later `Sleep` says maintenance), then `pmset: N entries not shown`, then the newest 39. The read takes about 3 s (a 2 MB log). |

Not captured: login (`ib watch` is not running yet; its `[startup]` lines show when it came up), dark wakes as they happen (they appear only in the `pmset:` lines after the next full wake), and keychain access failures in other processes (only `log stream` sees them). Two `ib watch` processes on one machine each run a helper, so each event is logged twice. Off macOS nothing starts.

### 8.16 Non-blocking Terminal Output

Writes through the writer's own fd never block the event loop, up to the exit drain. In Bun, `process.stdout.write` to a TTY blocks the whole JS event loop while the pty buffer is full, and everything else in `ib watch` shares that loop: peering (§20) answers, the poller, every timer. Ghostty stops reading its pty while the display is off, so on a locked Mac the dashboard froze until the display woke. On the CI Mac a 1 s timer ran 384 s late (`peering: 1 s timer ran 383.9 s late`, logged just before `system: screen unlocked`), and the peer dropped the link because its agents poll got no answer within 15/30 s. `Bun.stdout.writer()` blocks the same way. The guarantee covers only those writes; the rule for everything else is under "Queued, and the records first" below.

So the dashboard draws through `src/tui/terminal-writer.ts`:
- **Its own fd on stdout's terminal.** At startup it finds the device node of the terminal fd 1 is on: the character device under `/dev` (`tty*`) or `/dev/pts` whose identity equals fd 1's, which takes about 0.6 ms on macOS. The identity is `st_dev`, `st_ino` and `st_rdev`: `st_rdev` alone can collide across separate Linux devpts mounts. On macOS, fstat on fd 1, stat on its `/dev/ttysNNN` node and fstat on a fd opened there agree on all three (measured on ptys from Python's `pty.fork` and from `Bun.Terminal`). It opens that node with `O_WRONLY | O_NONBLOCK | O_NOCTTY`, and uses the fd only if its own identity matches fd 1's again. fd 1 is not touched: its open file description is shared with the user's shell, and `O_NONBLOCK` set there would outlive `ib watch` and break the shell. `/dev/tty` is not used for two reasons. It is the controlling terminal, which need not be fd 1's terminal: a launcher may use openpty() without a new session. And fstat on a `/dev/tty` fd reports `/dev/tty`'s own device (2,0 on macOS, measured), so it cannot be checked against fd 1. The alias is used in one case only: when stdout is itself redirected to `/dev/tty` (`ib watch > /dev/tty`), fd 1's identity is the alias's, so the lookup matches that node. It is never a generic fallback. When stdout is not a TTY, or its node is not found, does not open or is another terminal, it falls back to `process.stdout.write`, which still blocks.
- **No write blocks.** Bytes the terminal cannot take yet (EAGAIN, EWOULDBLOCK, EINTR, a partial write) stay queued, exactly and in order, so an escape sequence is never cut. Any other write error, such as EIO once the window is closed, turns the output off. They are retried on the next event-loop turn while the terminal took bytes in the last 3 ms, else every 10 ms (100 ms during a stall). The next-turn retries are needed for speed: a macOS pty takes at most 1 KB per write, and with output processing about a third of writes meet a full buffer even while the terminal keeps reading. Waiting 10 ms after each capped a reading terminal near 200 KB/s, where a blocking write delivered 320 KB/s.
- **Stalls.** A stall has two triggers, and its log line names the one that fired. Age: the queue has not emptied for 500 ms. That covers a terminal that stopped reading, but also one that keeps reading slower than `ib watch` draws, with bytes still moving. Size: the queue holds over 1 MB, which is a stall at once, however young the queue. During a stall, screen writes (frames) are dropped, and control writes (terminal modes, the title, restore sequences) are still queued. When the queue drains after frames were dropped, the writer requests one full redraw (`tui.requestRender(true)`), so pi-tui's differential renderer is back in step with the screen.
- **The shutdown queues its restores.** Every exit (a quit, a crash, a handled signal, any `process.exit`) runs one shared terminal cleanup, once. It queues every restore: color-scheme notifications off, the Type picker's Kitty flags reset, pi-tui's stop (cursor shown, bracketed paste off, the Kitty pop), and the title. The quit adds mouse-off, a cleared screen and `Quitting ib watch…`, and the crash teardown adds mouse-off and a cleared screen. pi-tui's width-exception crash stops the TUI itself before it throws; the crash teardown then skips `tui.stop()`, and `WatchTerminal.stop()` runs once anyway, so the restores go out once.
- **Queued, and the records first.** With the dedicated writer, all of these are queued without blocking, and the event loop writes them while the quit's shutdown runs; the stdout fallback writes them directly. Warnings (`logWarning`) stay on watch.log until the exit drain is done. The quit awaits two groups in turn:
  - First, together: the scheduler stop, the Telegram boot, dispatcher, outbox and connection monitor, and the peer shutdown (pending remote sends and starts, every `s` fan-out, and the peer service, together), each raced against 2 s, plus the layout save, which has no deadline. The peer service's own 1.5 s race covers an in-flight bind, the poller stop, the endpoint close and lock release, receipts and outbox polls, so any of them can still be in flight when the drain starts.
  - Then, with no deadline for the lifecycle work: `releaseSystemCoordinator()`. When this watcher held the last reference it kills the coordinator tmux session, after pausing the per-repo coordinators if the quit was a Ctrl+C. The separate Telegram red update gets up to 2 s.

  `process.exit(0)` runs from `.finally()`, so exit code 0 means the shutdown ended, not that its steps succeeded: a rejected coordinator release exits 0 too. `[exit]` (§8.14) is written before the exit drain, and `[crash]` before the crash teardown. The rule: only writes through the dedicated fd are guaranteed not to block before the exit drain. Anything else that touches the terminal before `[exit]` can wait on a stalled terminal, for example:
  - `setRawMode`, at startup, in the early restore, and in the cleanup for a handled SIGINT, SIGTERM or SIGHUP;
  - direct stderr writes: startup diagnostics and warnings before the TUI, `main().catch`, and crash text when stderr is not confirmed to be the same terminal;
  - the stdout fallback.

  Crash text is routed by an fd identity check, made once during startup after `installExitDrain()`: when the output is the dedicated writer and fd 1 and fd 2 are TTYs with the same identity (`st_dev`, `st_ino`, `st_rdev`), it is queued on the writer after the crash teardown's writes. A direct write there could block before `[exit]`, or land inside an escape sequence the terminal had taken only part of. Otherwise, and for a crash before that check, it is a direct stderr write: under `bounce.sh`, stderr is `tee`'s pipe; under `ib watch > /dev/tty`, stdout is the `/dev/tty` alias and stderr the terminal's own node, so their identities differ (unless stderr also points at the alias).
- **The terminal mode.** `setRawMode` is tcsetattr with `TCSADRAIN`, which waits until the kernel's pty queue has been read (it blocked 3 s on a full pty, measured). When the writer's own queue is empty after the restores were queued, stop() restores the saved mode (normally cooked) at once, as before, so a SIGKILL during the shutdown cannot leave the shell raw. Otherwise the restore is the exit drain's last step, and until then the terminal stays raw: a Ctrl-C is input, not SIGINT. An empty own queue does not prove the kernel's is empty. Just after a terminal stops reading, bytes it has not read yet make the early restore wait, and `setRawMode(true)` at startup can wait the same way. Accepted: no worse than before the writer.
- **Signals during the shutdown.** SIGTERM and SIGHUP stay handled after the shared cleanup, through the quit's shutdown. One arriving there ends the process through `process.exit` (143, 129), so the `[exit]` record, which keeps the quit's reason (§8.14), and the exit drain still run. A bare default kill would skip them.
- **The exit drain delivers the restores.** The exit drain (`installExitDrain`) is installed after every `exit` listener that writes to the terminal (terminal-cleanup's, the mouse-off one), and it clears the watch-running flag when it is done. It is the only step through the writer that may block. It first polls synchronously, with non-blocking writes, for up to 1 s. If the terminal still has not taken everything, the queued frames are dropped (a frame the terminal already took part of is finished, so no sequence is cut), and the rest goes out with blocking `writeSync` calls on fd 1. Then it restores the saved terminal mode if stop() left that to it. Once the drain starts, SIGHUP, SIGTERM and SIGINT are ignored, so closing the window during the blocking write makes it fail with EIO instead of killing the process, and the exit goes on. A closed window fails at once.
- **Why the exit waits.** The wait is deliberate, because a lost restore does lasting harm. The Kitty keyboard flags are a stack: a lost pop (`\x1b[<u`) leaves an entry pushed, the next `ib watch` pushes on top of it and pops only its own, and after it quits the shell gets Ctrl-C as `\x1b[99;5u`, so Ctrl-C cannot stop the `bounce.sh` countdown. fd 1 is still blocking (nothing sets `O_NONBLOCK` on it), and it is written directly, not through `process.stdout`, which keeps a buffer of its own. The pty keeps write order across its fds, so these bytes land after what the non-blocking fd wrote. `bounce.sh` blocks on its own terminal writes in that state anyway.

The watch.log lines, prefixed `terminal: `:

| Line | Meaning |
|---|---|
| `drawing through <device node> without blocking` | startup: the non-blocking writer is in use, for example on `/dev/ttys014` |
| `stdout is not a TTY; drawing through process.stdout` | startup: stdout is a pipe or a file, not a terminal |
| `no device node under /dev for stdout's terminal; …`, `cannot open <node> (<code>); …` or `<node> is not stdout's terminal; …`, each ending `drawing through process.stdout, which blocks when the terminal stops reading` | startup: stdout is a terminal, but the blocking fallback is in use, and why |
| `output backlog of <size> (not drained for <s> s); dropping frames until it drains` | a stall started on the age trigger: the queue has not emptied for 0.5 s. The terminal stopped reading, or reads slower than `ib watch` draws. |
| `output backlog of <size> (over the 1.0 MB cap after <s> s); dropping frames until it drains` | a stall started on the size trigger, at once |
| `output backlog drained after <s> s; dropped <n> frame writes (<size>)`, with `, full redraw` when n > 0 | the stall ended, and a full redraw was requested if frames were dropped. Its length counts from the first byte the terminal did not take. A pi-tui render is two or three frame writes. An exit drain that switches to blocking writes can end without this line. |
| `output still backlogged after the exit wait; dropped <size> of queued frames, blocking until it takes the remaining <size>` | the exit drain's 1 s wait ran out; the exit now waits for the terminal, after the `[exit]` record |
| `output still backlogged after the exit wait; dropped <size> of queued frames, nothing else to write` | the same, but only untouched frames were pending: nothing was written, and only later writes block |
| `it took the remaining <size> after <s> s` | the blocking writes completed: every one of those bytes was written, this long after the line above |
| `writing to the terminal failed (<code>); ib watch stops drawing` | a write failed with an error other than EAGAIN, EWOULDBLOCK or EINTR (those are retried), such as EIO when the window closed: output is off from then on |

A backlog pair (`output backlog of …`, then `output backlog drained …`) appears only when output was pending long enough or large enough to meet a trigger. A locked screen with nothing to draw logs none. With the writer, a terminal that stops reading no longer makes a late `peering: 1 s timer` line. Such a line can still mean the system slept or the process was suspended. `scripts/tty-stall-check.py` (run it with `python3 -I`) checks the writer on a real pty that stops reading, and `src/tui/terminal-writer-pty.test.ts` is the short suite version.

---

## 9. Multi-Repo Registry

`addRepo` refuses a path whose real path equals `$HOME`, including a symlink to it, to prevent collision with the user-wide `~/.itsybitsy/` state. Subdirectories of HOME remain valid.


### 9.1 Registry File

itsybitsy monitors multiple git repositories. The list of watched repos is stored in:

```
~/.itsybitsy/repos.json
```

This file is user-wide and persists across sessions. It is managed through `ib` (`ib add`, `ib remove`, `ib notes`) and `ib watch` — do not edit it manually.

### 9.2 Registry Format

```json
{
  "repos": [
    { "path": "/Users/me/projects/my-app", "name": "my-app" },
    { "path": "/Users/me/projects/other-repo", "name": "other-repo" }
  ]
}
```

Each entry stores the absolute registration path in `path` and the registry name in `name`. For `ib add`, the registry name defaults to the basename of the registration path. An optional `nickname` supplies a user-defined display name. An optional `notes` holds free-form text about the repo, edited in the `ib watch` info panel or with `ib notes` (§9.3); clearing the notes removes the key rather than storing `""`.

Coordinators take their IDs from the basename of the resolved Git repository root, sanitized as §12.2.2 describes (`adamwulf.me` → `adamwulf_me`). For both new and registered entries, the registry compares those sanitized IDs ignoring case, using the registration path's basename whenever Git cannot resolve a root. So two folders that differ only in case, or only in characters the sanitizer replaces (`a.b` and `a_b`, `A B` and `a_b`), clash. A match takes precedence over a registry-name or nickname clash. The refusal names the coordinator ID and the folder it came from, says the match ignores case, names the existing repo's coordinator ID, name and path, and requires a repo root whose folder name gives a different ID: `Cannot register <path>: its coordinator id "<id>" (from repo root folder name "<folder>") matches, ignoring case, the coordinator id "<existing id>" of registered repo "<name>" (<path>). …`

**Repo names are unique, case-insensitively.** A repo's `name` is the middle segment of its agents' row keys in `ib watch` (`<machine>/<repo>/<agent>`, §17.1), and what a peer is sent as `repoRegistryName` (§20.4). `checkNewRepoEntry` (which `ib add`, the folder browser's `[ Add ]` and its `[ New Repo ]` all go through) refuses a new entry whose name equals, ignoring case, a registered repo's `name` or `nickname`: `"<name>" is already the name of a registered repo (<path>) — repo names must be unique; <hint>`. The hint (also on the refusal of a team's name) is the way forward for the path taken:

- `ib add` and the folder browser's `[ Add ]` show `use ib add <path> <name>` (§9.3). Choosing a different registry name resolves a name or nickname clash only when the folder names give different coordinator IDs.
- The folder browser's `[ New Repo ]`: `choose another folder name`, since it names the repo after the folder it creates (and checks before creating it).

Only new entries are checked: duplicates registered before this rule stay as they are (no migration). A nickname rename (`r` on a repo header) does not change `name`, so it re-keys no row.

### 9.3 Registry Commands

When a worktree agent runs `ib look <id>` or `ib look @<repo>/<id>`, its
watchdog resolves the address and reads the output. The same command works
when the target's repo is outside the caller's sandbox. The default capture
requests 100 lines, `--lines N` chooses a history depth of 1 to 10,000 lines
for watchdog captures, and `--all`
requests 10,000 lines. If the tmux pane is unavailable, the watchdog reads
the target's `agent.log`. With `--follow`, the client requests fresh
read-only snapshots until interrupted with Ctrl+C. A reassigned nickname
ends the follow so that it cannot silently switch agents. A direct terminal
invocation still attaches read-only to tmux and detaches with Ctrl+b d.

| Command | Description |
|---------|-------------|
| `ib add [path] [name]` | Add a repo to the registry. `path` defaults to the current working directory (`process.cwd()`) and is stored as an absolute path, even for a subdirectory, a non-Git folder, or a path that does not exist. The optional `name` overrides the registry name. Registration fails for `$HOME`, an invalid name (allowed characters are `[A-Za-z0-9_-]`, length 1–64), the reserved name `coordinator` (§12.3.1), a team's name, or an already registered path. It also fails if the coordinator ID from the resolved repo root's basename, or the registry name, clashes under §9.2. For example, with the repo root `/a/app` registered, `ib add /b/app second` fails for another repo rooted at `/b/app`, and with `/a/site.me` registered, `ib add /b/site_me second` fails too. A `path` or `name` that starts with `-` (such as `ib add --name app-two`, which would otherwise register a nonexistent `<cwd>/--name`), or more than two arguments, is refused with the usage text on stderr (exit 1) and nothing is registered. |
| `ib clone <git-url> [subfolder]` | Clone under `repos.cloneRoot` and register the checkout. The optional subfolder is a relative parent directory. The URL follows the HTTPS or SSH grammar in §20.5. The CLI also refuses HTTPS query strings and fragments. Its final path component, with trailing slashes and one `.git` suffix removed, supplies both the folder name and the registry name, preserving case. The destination must stay inside the clone root, including after symlink resolution. Existing destinations and registry conflicts (§9.2) are refused before cloning. A Git failure leaves the registry untouched. If registration fails after Git succeeds, the error gives the path to the retained checkout. |
| `ib remove <path\|name>` | Remove a repo from the registry. The argument is required (without it: `Usage: ib remove <path\|name>`, exit 1). A registered path (resolved to an absolute path) is removed directly; otherwise the argument is matched like every by-name lookup (`resolveRepo`: name or nickname ignoring case, or a path). Errors when nothing matches (`Repo not found: <arg>`) or when a name matches more than one repo (the candidates are listed). |
| `ib list` (alias `ib ls`) | List registered repos and their agents, each nested beneath its manager by the tree's nesting rule (§20.5). Every active agent is listed: a manager cycle is entered at its first member and the other members nest beneath it, and a self-managed agent is a root. A per-repo coordinator is listed with its children beneath it. `ib list --json --no-peers` and `ib state` list the same local repo agents. `ib list` and `ib tree` also show the system coordinator as `@system`, ahead of the repos (text: a `System` heading above the repos, tree: its first row; JSON: the first element, with `agentType` `system-coordinator` and `repo`, `repoPath` and `manager` `null`). Its state is the one `ib watch` shows, including `waiting` once its Stop hook has fired (§12.1.6). It comes from a read-only capture of its pane plus the recorded turn state (`readSystemCoordinatorListing()`), with no autoprompting, prompt acceptance or clearing of the record, so any caller can list it. `ib list --manager` leaves it out, and `ib state` does not show it. `ib list --manager <id>` (and `ib state --manager <id>`), in text and JSON alike, lists the agents `<id>` manages by `meta.manager` in its repo, not the drawn tree: those that name it, those that name them, and so on, each once, depth first and oldest first, with the depth below it. So in a manager cycle each member lists every other member, also the member the drawn tree does not put anything beneath. `ib tree` (alias `ib agents`) draws the dashboard's flat list, where repo coordinators are hidden and their children sit at the root (§12.4.2). A running worktree agent submits the display flags to its own watchdog, including when sandboxing is disabled. The watchdog resolves `--manager` from the requester's repo and returns the ordinary text or `--json` output, plus any `--verbose` warnings on stderr. An unavailable watchdog or failed request returns an error. Agents launched with `IB_AGENT_DIR` can list from any directory. After upgrading, restart an older agent to load the new watchdog and export its queue location for commands run outside the worktree. Humans, shared-checkout agents and the system coordinator list directly. |
| `ib list-repos [--json \| --md]` | List the registered repos and their notes (the entry's `notes`, edited in the `ib watch` info panel or with `ib notes`), without reading any agent directory (alias `ib repos`). Prints one line per repo in registry order: the display name (the nickname when set, else the registry name), padded to the longest, then two spaces and the path. A repo's notes follow on their own lines, indented to the path column, with trailing whitespace dropped. With no repos it prints `No repos registered. Use 'ib add <path>' to add one.` `--json` prints an array of `{ "name", "nickname", "path", "notes" }`, where `name` is the registry name, `notes` is the stored text unchanged, and `nickname` and `notes` are `null` when unset; an empty registry gives `[]`. `--md` prints a Markdown table with `Name` (display name), `Path` and `Notes` columns. Each `\|` in a cell is escaped as `\\|`, and the lines of a note are joined with `<br>`. An empty registry gives the same message as plain text. `--json` and `--md` together are refused with the usage text on stderr (exit 1). |
| `ib push <repo-id>` | Push the repo's `main` (or `master`) branch to every configured remote. A configured remote is one `git remote -v` shows with a URL: a config entry alone, such as a global `remote.origin.tagopt`, makes plain `git remote` list an "origin" in every repo, and that name is ignored here, in `ib pull`, and in `ib merge`'s pull and push (§3.4). Each remote is attempted independently and gets one status line (`✓ <remote>: pushed main` or `✗ <remote>: <git error>`); exits non-zero if any remote failed. With `merge.pushAfterMerge` on, `ib merge` runs this same push after a merge into main (§3.4 step 4). |
| `ib pull <repo-id> [--interactive]` | Bring the repo's `main` (or `master`) branch up to date with every configured remote. For each remote: `git fetch <remote>`, then `git merge --ff-only <remote>/main`; if that cannot fast-forward, `git rebase --rebase-merges <remote>/main`, which replays local commits, merge commits included, on top of the remote. Never creates a merge commit of its own, never flattens merges, never forces. It also refuses to rebase when that would rewrite a commit another remote's main already has (a fork plus the project it was forked from, or a remote with unrelated history), since `ib push` could then no longer update that remote. Before fetching anything it errors, changing nothing, if the branch is not checked out (or a rebase is already in progress) or the working tree has uncommitted changes to tracked files (untracked files do not count). After each fetch that succeeds, and again just before a rebase, it checks the checkout: if another branch was checked out meanwhile, that remote reads `✗ <remote>: 'main' is no longer checked out in <path>; not updating it`, it is neither merged nor rebased, and no further remote is attempted. Each remote gets one status line in the `ib push` format: `✓ <remote>: pulled main`, `✓ <remote>: rebased main onto <remote>/main`, or `✗ <remote>: <error>`. A rebase that fails is aborted (`git rebase --abort`), leaving the branch as it was; when it failed on conflicts, its line names the conflicted files. With `--interactive`, a rebase that stops on conflicts is instead left in progress: its line lists the conflicted files and the steps to finish (resolve, `git add`, `git rebase --continue`, or `git rebase --abort`), and no further remote is attempted. Any failed remote makes the command exit non-zero. |
| `ib notes show <repo>` | Print the repo's `notes` as stored. A repo without notes prints nothing on stdout and `No notes for <name>` on stderr, and exits 0. |
| `ib notes set <repo> [text...]` | Replace the repo's `notes` with the text (the arguments joined by spaces). With no text, the notes are read from stdin, as `ib send` reads its message, so multi-line notes can come from a quoted heredoc (`ib notes set <repo> <<'EOF'`); notes read from stdin have surrounding whitespace trimmed. Empty or whitespace-only notes are refused (exit 1): use `ib notes clear`. Prints `Set notes for <name>`. |
| `ib notes clear <repo>` | Remove the repo's `notes`. Prints `Cleared notes for <name>`. |

`ib list` and `ib tree` also display agents from connected peers reported by the local `ib watch`, including agents in repos registered only on a peer. Peer groups follow the local rows and use `<machine>/<repo>/<id>` with the peer's clean machine name and the repo's registry name. Peer managers nest agents within their own machine and repo. `ib tree` hides peer repo coordinators and puts their children at the root, just as it does locally. `ib list --json` adds `peer` and `address` to peer rows and uses `null` for unavailable fields such as the full prompt and worker flag. Use `--no-peers` on either command for a local-only view. `ib list --manager` always scopes the listing to the given local manager's team.

For `ib notes`, `<repo>` resolves through `resolveRepo` like every by-name lookup (name or nickname ignoring case, or a path), and the verb is always explicit, so a repo named `set` is still a repo. Only `-h`/`--help` in the verb or repo position prints help (`ib notes --help`, `ib notes set --help`); after the repo it is part of the notes (`ib notes set app run ib list -h first` saves that text). An unknown verb, a missing `<repo>`, an extra argument to `show` or `clear`, and an unknown or ambiguous repo each exit 1 and change nothing. Any agent may run `ib notes show`; only coordinators among agents may run `ib notes set` and `ib notes clear` (§12.1). A running `ib watch` does not watch the registry: it reads it at startup and again only after it adds, creates or clones a repo, so notes changed by `ib notes` show there after a restart. An edit typed into its info-panel notes editor saves the editor's whole text, so it replaces whatever `ib notes` wrote in the meantime.

The `ib watch` TUI reads this registry at startup and monitors all registered repos simultaneously.

---

## 10. Setup Dialog

### 10.1 Dialog Structure

The Setup dialog is accessible via the `h` keybinding in `ib watch`. It has four tabs.

| Tab Index | Tab Name | Description |
|-----------|----------|-------------|
| 0 | **Hooks** | Manage global hook installation. Shows two items: **Safety hooks** (path isolation + status injection + session-start context, grouped as one toggle) and **Task interception** (intercept-task hook). Per-agent hooks (path-check, stop) are installed automatically per agent and are not shown here. |
| 1 | **Config** | Edit user-wide configuration keys from `~/.itsybitsy/config.json` (e.g., `externalDiffTool`, `autoCompactThreshold`). Changes are written back via `writeConfig()`. |
| 2 | **Peers** | Show this install's id, endpoint status and paired peers, and pair with another install (§20.1). |
| 3 | **Scheduled** | List, add, edit and delete scheduled tasks (§21.4). |

Tab and Shift+Tab cycle through the tabs. The number keys `1` to `4` select a tab directly, except while the pairing id, code, or name input has focus (§20.1). `I` opens setup directly on Peers.

### 10.2 Permissions Editor

A **permissions editor** sub-dialog exists in the Config tab code for historical reasons, but its target config keys (`permissions.all.*`, `permissions.repo.*`) were removed from `CONFIG_KEYS` when permission lists migrated into agent-type layer files (see §2.3). The UI is retained as defensive dead code and is no longer reachable through normal navigation. All permission edits now happen by editing the corresponding `.md` file directly: `~/.itsybitsy/agent-types/_all.md`, `~/.itsybitsy/agent-types/_non_coordinator.md`, or per-type files (`manager.md`, `worker.md`, `repo-coordinator.md`, `system-coordinator.md`). Changes take effect for newly created agents — existing agents' `settings.local.json` is not modified retroactively.

---

## 11. Sidebar Layout

### 11.1 Layout Structure

The `ib watch` TUI uses a three-column layout:

```
┌──────────────┬──────────────────┬──────────────────────┐
│  LEFT SIDEBAR│  tmux pane       │  right pane (cycling) │
│  (60 cols)   │  (resizable)     │  modes: log / prompt /│
│              │                  │  denials / tree /     │
│  Agent Tree  │                  │  errors / diff /      │
│  (compact)   │                  │  questions / status / │
│              │                  │  repo                 │
│──────────────│                  │                       │
│  Info Panel  │                  │                       │
│  (selected   │                  │                       │
│   agent)     │                  │                       │
│──────────────│                  │                       │
│  Coordinator │                  │                       │
│  Claude      │                  │                       │
│  (tmux out)  │                  │                       │
│──────────────│                  │                       │
│ > input█     │                  │                       │
│──────────────│                  │                       │
└──────────────┴──────────────────┴──────────────────────┘
  status bar (2 lines)
```

The input field location depends on which panel has focus: when the coordinator has focus and is selected (TMUX view in main area), the input field appears at the bottom of the coordinator tmux pane in the main area; when the active agent pane has focus, it appears at the bottom of the tmux pane in the main area (see §13.4).

The left sidebar defaults to 60 columns (resizable via `[`/`]` when a sidebar panel has focus, range 30–120). It is a vertical stack containing two sections: agent tree (top) and info panel (bottom). The system coordinator has no sidebar section of its own — it is a row in the agent tree (first, in the Agents and Favorites tabs), and when that row is selected the main area shows its tmux output at full width. The main area to the right of the sidebar retains the existing split-pane layout: tmux output on the left and cycling right pane on the right.

### 11.2 Left Sidebar

The sidebar defaults to 60 columns wide, resizable via `[`/`]` when any sidebar panel has focus (range: 30–120 columns). A vertical separator (`│`) divides the sidebar from the main area.

The sidebar renders two vertically stacked sections, separated by horizontal rules:

1. **Agent Tree** — compact agent list (see §11.3)
2. **Info Panel** — details for the selected agent (see §11.4)

The relative heights of these sections are determined as follows:

```
available = terminal_rows - header(1) - separator(1) - status_bar(2)
tree_height = min(MAX_TREE_HEIGHT, agent_count + repo_count)  // up to 7
info_height = max(1, available - tree_height - separators(1))
```

- The agent tree occupies up to 7 rows (same as the current `MAX_TREE_HEIGHT`), with scroll indicators (`▲`/`▼`) if more rows exist.
- The info panel fills the rest (minimum 1 row).
- If the terminal is too short to fit both sections, the info panel shrinks first (down to 0 rows — hidden entirely).

### 11.3 Compact Agent Tree

In the sidebar layout, the agent tree uses a compact row format to fit within 60 columns:

```
icon agent-id          state      age
```

Each row shows:
- **Icon**: Resolved from `meta.json` `agentIcon` field, falling back to legacy detection (`◇` coordinator, `⚙` worker, `◆` manager). Custom types can define any icon character (see §2.6). `⚠` prefix if orphaned.
- **Agent ID**: e.g., `agent-a1b2c3d4`
- **State**: color-coded, right-aligned
- **Age**: e.g., `2h`, `3d`

**Omitted from tree rows** (moved to info panel): model name and prompt/summary text. These are displayed in the info panel (§11.4) for the currently selected agent.

Repo headers remain as-is: `▾ repo-name` or `▸ repo-name` (bold).

**Peer agents.** The Agents tab shows local and remote agents under one header per registry name. Remote agents use the row format above, appear in italic and participate in the V filter. Selecting a remote agent or remote-only repo limits the available actions (§20.5).

### 11.4 Info Panel

The info panel displays details for the currently selected item. It is read-only (no interactive elements). When focused via Tab cycling (see §13), `{`/`}` resize its height and `[`/`]` resize the sidebar width.

**When an agent is selected**, the info panel shows:

1. **Stoplight indicators** (one per line):
   - `● <CLI>` — the agent CLI's process, labelled from the model's selector: `Claude` (`claude:` and legacy bare names), `Codex` (`codex:` and the Codex-backed `fugu:`), `Antigravity` (`agy:`), or `Agent` when the model names no known CLI. The repo header's coordinator stoplight uses the same label after `Coord `. Green if `claude_pid` (written by every CLI's spawn, not only Claude's) refers to a running process and, when `claude_pid_epoch` is present, the process start time is no later than that PID-write timestamp plus the documented 60s allowance; red otherwise. Legacy agents without the timestamp retain the PID-only check.
   - `● Watchdog (PID <pid>)` — uses the watchdog's observed `watchdog_pid` from `meta.transient.json`, falling back to `meta.json` when the transient has no valid PID. The dot is green if the PID is alive and, when the same observation has a `watchdog_pid_epoch`, the process start matches the recorded epoch within the 60s margin. An unavailable process start keeps a live PID green. The PID is shown even when the dot is red, and the row reads `● Watchdog` when no PID is known. The row is cut to the panel's width.
   - `● Tmux (PID <pid>)` — green if the agent's `tmux_session` is among the live tmux sessions, red otherwise. The PID identifies the pane's launcher when the session contains exactly one live pane and no additional panes. The watcher reads the pane inventory in one batch. Unknown, dead, or ambiguous panes leave the PID off the row.
   - `● Sandbox proxy (PID <pid>)` — shows the recorded proxy PID when kernel sandboxing is enabled and the PID is valid. Green if the PID is alive, red if it has exited, and grey if a remote peer reports the PID without its liveness.
   - `● Git Status (<short HEAD hash>, <N> commits)` — appends the current HEAD of the selected agent’s worktree, refreshed alongside the status; omits the parentheses when HEAD is unavailable (including an unborn branch). `<N>` is the number of commits on the worktree's HEAD that its review base does not contain, using the same base as `ib status` (§5.4) and `git rev-list --count <base>..HEAD`; singular `1 commit`. The count is omitted when git cannot resolve it (e.g. the parent's branch no longer exists). Green if the agent's worktree has no uncommitted work, yellow if it does. "Uncommitted work" is any line of `git status --porcelain` (staged, unstaged, or untracked) — the same rule the `ib new-agent` dirty-worktree gate applies. Grey while unknown: not probed yet, worktree missing (archived agent), or not a git directory. The dashboard probes the SELECTED agent's worktree only, once on selection change and then every ~3s, with `--no-optional-locks` so the probe never takes `index.lock` from under the agent's own git commands. Not shown on the repo header's coordinator stoplights.
2. **Full id** directly below Git Status. This is the agent's fully qualified address (§17.1). When a nickname is set and the labeled address exceeds the sidebar width, the panel shortens the machine and repo portion to keep the agent ID visible. If there is no room for that prefix, the panel shows `Id: <id>`, truncated to the sidebar width.
3. **Nickname** directly below the ID when set, styled like the other fields. The panel truncates `Nickname: <nickname>` to the sidebar width.
4. **Type** follows Nickname, or the ID when no nickname is set. The row shows `meta.agentType`, with the same fallback as `ib info`: `worker` when `meta.worker` is true and `manager` otherwise.
5. **Model** directly below Type. The row shows the agent's model selector (e.g., `claude:sonnet`).
6. **Sandbox and Paths** show the kernel sandbox status and one row for each non-empty path list. When all lists are empty, the panel shows `Paths: runtime roots only`.
7. **Manager warning** appears when applicable and names the agent's archived or missing manager.
8. **Summary/Prompt** shows the agent's summary or falls back to its prompt, wrapped to sidebar width.

**When a repo header is selected**, the info panel shows:

1. **Repo path**
2. **Agent count** and per-state breakdown (e.g., `running: 2, waiting: 1`)

When the repo has a coordinator, the header also shows its `Coord` process rows under the same PID rules.

**Remote selection** (§20.5). For a remote agent, the info panel draws every field of a local agent's panel, through the same renderer, under a first `Machine: <peer> · <link status>` line. The stoplights, Git Status and Paths come from the agent's machine (`agent-probe`, §20.4), read at the local probe's 3-second interval only while the agent is selected, no dialog is open and the info panel shows it, each read checked as it starts, in the agent's queue with its right-pane reads. Until the first answer and after a failed probe the lights are grey and Paths is one `Paths: unknown` line, its value grey; a probe that is skipped or that the agent's machine refuses as busy changes nothing, so the last answer's lights and Paths stay, and the next tick reads. In an answer the CLI light can be grey on its own, when its machine could not read the CLI's start time in time. Sandbox comes from the agent list (§20.4). For a remote-only repo, it shows the repo and its agent count.

Process labels use the normal text color and `(PID <pid>)` suffixes use dim text, like the panel's field labels. The suffixes start in one column: each label with a PID is padded to the widest label with a PID in its group of process rows. The CLI row includes its recorded PID even when its dot is red or grey. Remote process PIDs come from the selected agent's `agent-probe` answer. The optional fields follow the lights' selection, busy, and failure rules. A missing or invalid PID leaves the stoplight label alone and omits the proxy row when its PID is unavailable.

**Process liveness check**: To determine if a PID is alive, use `process.kill(pid, 0)` (signal 0 checks existence without sending a signal). `ESRCH` means the process is gone. Permission and other probe errors leave the process light alive. Check on each local render cycle (the info panel re-renders when the watcher fires or the selection changes).

### 11.5 Terminal Size Requirements

Minimum terminal size: **140 columns × 24 rows**.
- Sidebar: 60 columns (default) + 1 separator
- Main area: 79 columns minimum (same as current 80-column minimum for the split pane)

Terminals narrower than 140 columns or shorter than 24 rows display a warning: `[Terminal too small — resize to at least 140×24]`.

---

## 12. Coordinator System

The coordinator system has two tiers: one **system coordinator** that manages work across all repos, and **per-repo coordinators** that manage work within a single repo. The system coordinator is auto-spawned when `ib watch` launches (§12.1.2). Per-repo coordinators are created manually via CLI, TUI, or the system coordinator (§12.2.3). Together they form a coordination hierarchy: user → system coordinator → per-repo coordinators → agents. Addressing uses `@`-based syntax for coordinator targets and bare agent IDs for direct agent messaging (§12.3.1).

### 12.1 System Coordinator

#### 12.1.1 Purpose

The system coordinator runs from `~/.itsybitsy/` with restricted permissions and coordinates agents across registered repositories through `ib` commands. Choose Claude, Codex, or an LM Studio model in `system-coordinator.md`. The dashboard and Telegram both reach this session.

#### 12.1.2 Lifecycle

**Auto-spawn on startup.** When `ib watch` launches, it checks for an existing system coordinator tmux session. A new launch resolves `system-coordinator.md`'s `model:`, then `_all.md`'s `model:`, then `claude:opus`. The supported selectors are `claude:<model>`, `codex:<model>`, and `lmstudio:<model-id>`. LM Studio uses the Codex CLI with the first available model ID in the preference list and the detected context window when available (§18.3).

**Codex and LM Studio.** Launch and restart verify stable Codex CLI 0.165.0 or newer, resolve the model and check the hook dispatchers from the coordinator home before creating or replacing the pane. The original tmux pane is tagged with a launch ID and its shell execs the Codex CLI or its package launcher. The watcher binds the native Codex process and its start time to that pane, then submits a fixed startup check when Codex displays its idle composer. SessionStart authenticates process ancestry, supplies the system role and bounce context, and records the conversation ID with the exact model and provider. UserPromptSubmit confirms the same conversation and blocks the check before inference. An idle pane with the authenticated hook acknowledgement is eligible for delivery, including when another watcher adopts the launch from disk. The outbox uses bracketed paste and checks the bound socket, pane, and process again before submitting. A restart or bounce resumes that conversation when the selected provider and resolved model still match. A backend switch or fresh restart starts a new conversation. A failed resume retries once with a fresh session. A failed initial launch closes its original pane. Fresh restart preserves existing dashboard references.

**Claude.** A new Claude launch follows these steps:

1. Ensure `~/.itsybitsy/` exists and is a git repository (`git init` — a standard repo, not `git init --bare`). This is required because Claude Code only loads `<cwd>/.claude/settings.local.json` when the CWD is inside a git repo. Add a `.gitignore` with `*` to prevent accidental commits of coordinator data files.
2. Write `~/.itsybitsy/.claude/settings.local.json` with system coordinator permissions (§12.1.3), plus `disableRemoteControl: true` unless `system-coordinator.md` sets `remoteControl: true` (§15.3.2)
3. Create a tmux session named `ib-coordinator` with working directory `~/.itsybitsy/`
4. Start Claude Code inside the session in interactive mode (`claude --model <model>` on fresh, `claude --resume <id> --model <model>` on resume — where `<model>` is resolved by walking the precedence chain `~/.itsybitsy/agent-types/system-coordinator.md` `model:` > `~/.itsybitsy/agent-types/_all.md` `model:` > `claude:opus` (see §12.5)). Both lines gain `--remote-control <name>` (configured by `coordinator.remoteControlName`, defaulting to `itsybitsy coordinator`) when `system-coordinator.md` sets `remoteControl: true` (§15.3.2). The tmux session is launched with `bash` as its command (i.e. `tmux new-session -d -s ib-coordinator -c <home> bash`) so the pane always runs bash regardless of the user's default `$SHELL`. The single `tmux send-keys` call carries the full launch line, run via `Bun.spawn(["tmux", "send-keys", "-t", "ib-coordinator", "<launch-line>", "Enter"])`. All tmux interactions use `Bun.spawn` with array arguments — never shell strings. **Note**: The `-p` flag is NOT used because it runs Claude in non-interactive print mode (exits after one response). The system coordinator must run as an interactive session to accept ongoing input. No positional prompt arg is passed — the prompt body is delivered by the SessionStart hook (§12.1.5).

**Shared across instances**: Multiple `ib watch` instances share the same `ib-coordinator` tmux session. On startup, check if the session already exists (`tmux has-session -t ib-coordinator`). If it does, just display its output — do not create a new one. **TOCTOU note**: There is a race window between the `has-session` check and `new-session` creation. If two `ib watch` instances start simultaneously, both may see no session and attempt to create. Mitigation: `tmux new-session` fails if the session already exists — catch the error and fall through to the "session already exists" path.

**Auto-close on exit**: When `ib watch` exits (Ctrl-C), kill the coordinator tmux session **only if** no other `ib watch` instances are displaying it. Detection uses a PID-based reference file at `~/.itsybitsy/coordinator.refs`: each `ib watch` instance appends its PID on startup and removes it on exit. All reads and writes to this file use atomic operations (read → prune stale → write to temp file → rename over original) to prevent corruption from concurrent `ib watch` instances. Before killing the session, stale PIDs are pruned by checking liveness (`process.kill(pid, 0)`). When no live PIDs remain, the session is killed. This PID-based approach is crash-safe — if an `ib watch` instance crashes without cleanup, its PID will fail the liveness check on the next startup and be pruned automatically. A simple integer counter would leak references on crash. This is necessary because `ib watch` does not *attach* to the coordinator session (it polls via `capture-pane`), so `tmux list-clients` cannot detect active viewers. Once this shutdown starts, `ib watch` ignores further Ctrl-C (`SIGINT`), so a second press cannot kill it before it releases its reference and orphan the coordinator; `SIGTERM` still ends a stuck shutdown.

**Persistence across restarts**: Killing and restarting `ib watch` preserves the tmux session if references remain. The session is long-lived — it is not killed when the last agent completes.

**Bounce**: `ib bounce` asks `ib watch` to quit through the same shutdown path as Ctrl-C. `ib watch` waits 5 seconds (`BOUNCE_QUIT_DELAY_MS`) after the signal before it starts that shutdown: `ib bounce` is a tool call in the coordinator's Claude session, and Claude Code records the call's result in the transcript only after the call returns, so quitting at once killed the session before the result was saved. The shutdown releases `ib watch`'s `coordinator.refs` entry and, as the last one out, kills the coordinator session. Unlike Ctrl-C it does not pause per-repo coordinators (§12.2.3), because `bounce.sh` relaunches `ib watch` within seconds. The repo's `bounce.sh` runs `./ib pull ./`, `./build.sh` and `./ib watch` in a loop, with a 5-second countdown after each exit, so the relaunched `ib watch` is a fresh build of the pulled checkout. A failed pull is reported and does not stop the loop; the build then uses what is checked out. Before the first build there is no `./ib`, so the pull is skipped. That relaunch resumes the coordinator's newest transcript. After each run the script appends the run's exit status to `watch.log`, and it keeps a copy of `ib watch`'s stderr in `watch-stderr.log`, so a native crash leaves a record (§8.14).

`ib bounce` finds `ib watch` in the process table, not in `coordinator.refs`: the dashboard's own `x` and `/restart` drop its refs entry (`discardSystemCoordinator`), so the refs file can miss a running `ib watch`. A process counts only when its command line starts with an `ib` binary followed by `watch` (`./ib watch`, `/usr/local/bin/ib watch`). An agent's `claude` process carries its whole spawn prompt in argv, so a prompt that mentions "ib watch" must not count. It refuses unless there is exactly one `ib watch` and its parent process is `bounce.sh`. Two watchers releasing `coordinator.refs` at the same moment can each write back the other's PID, so neither kills the coordinator session and the bounce never restarts it. And an `ib watch` that `bounce.sh` did not start is never relaunched, which would leave the coordinator and Telegram down. Before sending `SIGUSR2`, it writes `~/.itsybitsy/coordinator-bounce.json` (`{ bounced_at }`, ms epoch); if the signal cannot be sent, it removes the file again.

The `@system` SessionStart hook (§12.1.5) reads and deletes the marker on a `startup` or `resume` session start, and appends a note to `additionalContext` saying when the bounce happened. The note also says whether the `ib` running the hook (the one on `PATH`) was built after `bounced_at`. If it wasn't, the build failed or `PATH`'s `ib` is not the `./ib` that `bounce.sh` builds, and merged ib work is not live. A `compact` or `clear` session start leaves the marker alone.

`ensureSystemCoordinator` checks for the bounce marker before launching Claude because the launched session's hook deletes it. When the marker is present and the call starts a fresh or resumed session, it waits for launch readiness and then sends `ib watch has restarted after a bounce` through `sendToSystemCoordinator`, the path `ib send @system` uses, with the watchdog sentinel as sender (`[sent by watchdog]: …`). The hook deletes the marker on that first session start, so the message is sent once per bounce. A failed send is logged to `watch.log`.

The dashboard's send-message dialogs and system coordinator input box intercept a trimmed, exact `/bounce` as a command for this machine's `ib watch`. Telegram accepts the same plain-text command from an allowed sender, including when the coordinator is offline. Both use the checks above and report a refusal to the requester.

When Telegram is configured, the watcher queues `ib watch bounce started.` through the `ib tgsend` outbox when it accepts the signal, regardless of where the bounce was requested. For Telegram commands, this is the acknowledgment in the configured outbound chat. A request from a different allowed chat also gets an acknowledgment there. The quitting watcher leaves a separate completion marker for its `bounce.sh` process. After that same script's replacement watcher starts its dashboard and finishes its first agent scan, the replacement queues `ib watch bounce completed.` and clears the marker.

`ib help` lists `bounce` only when run from the system coordinator's cwd, and §12.1.3 denies it to every other agent. A human at the CLI can still run it.

#### 12.1.3 Permissions

The system coordinator runs from `~/.itsybitsy/`, which is not initially a git repository — it is initialized as one during coordinator startup (§12.1.2 step 1) so that Claude Code loads `settings.local.json`. Claude Code reads `settings.local.json` from `<cwd>/.claude/settings.local.json`. Therefore, the coordinator's permissions file is written to `~/.itsybitsy/.claude/settings.local.json` before spawning:

```json
{
  "permissions": {
    "allow": ["Bash(ib:*)", "ToolSearch", "ScheduleWakeup", "CronCreate", "CronDelete", "CronList"],
    "deny": ["Read", "Write", "Edit", "MultiEdit", "Glob", "Grep", "LS", "NotebookEdit", "WebFetch", "WebSearch", "Task", "TaskOutput", "Agent", "KillShell", "EnterPlanMode", "ExitPlanMode"]
  }
}
```

**Note**: Claude Code requires a project directory context to load `settings.local.json`. Since `~/.itsybitsy/` is not initially a git repo, the coordinator startup must run `git init` there (a standard repo, not `--bare`). This matches the existing settings pattern and is simpler than passing permissions via `--allowedTools` CLI flags.

This ensures the system coordinator can only run `ib` commands (e.g., `ib list`, `ib send`, `ib merge`, `ib new-agent`, `ib retire`, `ib rehire`, `ib status`, `ib diff`), use `ToolSearch` to discover available deferred tools, and schedule its own check-ins. It cannot access files, browse the web, or spawn sub-agents directly. `Bash(ib:*)` and `ToolSearch` are the hardcoded floor in `src/coordinator.ts`. The scheduling tools (`ScheduleWakeup`, `CronCreate`, `CronDelete`, `CronList`) come from the `system-coordinator.md` layer, which is read from `~/.itsybitsy/agent-types/system-coordinator.md`. The shipped default (`docs/agent-types/system-coordinator.md`) allows them. §2.7 never overwrites an existing installed copy, so an older install has these tools only if its own copy allows them. The watchdog does not notify `@system` about agents it starts in other repos, so it needs these tools to follow up on them, and the coordinator wait hint (§6.1) tells it to use them.

**Outbound Telegram is system-coordinator-only.** The system coordinator is the only agent that receives Telegram messages, so it is the only agent that may run `ib tgsend`, `ib tgsendfile`, or `ib tgreact`. Every other agent — worker, manager, and per-repo coordinator — still has `Bash(ib:*)`, but the PreToolUse hook (`checkIbCommandAccess`, `src/hooks/agent-path.ts`) denies these three commands for any caller that is not `@system`. Claude, codex, and agy agents all use this check. The check reads shell words, so a quoted message or a heredoc body that only mentions `ib tgsend` is not denied. A human at the CLI is not affected.

**Codex permission enforcement.** Codex and LM Studio use the shared system permission floor and agent-type layers through the dedicated `@system` PreToolUse hook. For ordinary `ib` commands such as `ib pull <repo>`, the hook applies the merged Bash permissions. A matching type-level deny takes precedence over the `Bash(ib:*)` floor. The hook denies native file, patch, collaboration and auxiliary shell tools and returns approved shell commands unchanged. The launcher disables approvals and login shells, starts in the coordinator home, and prepends the installed `ib` directory to `PATH`. A custom Codex shell environment must keep `ib` on its effective `PATH`. The CLI matches literal Bash denies against expanded arguments and checks protected operations and resolved file operands, including relative paths. Configuration and identity credentials are unavailable through these file operations. The system process retains filesystem access so verified `ib` commands can act across registered repos and enqueue Telegram replies directly. The hook validates the original pane and caller ancestry, denies invalid inputs or unexpected sessions, and blocks if the hook dispatcher fails to run. Remote Control and iMessage flags apply to Claude launches. Codex check-ins use worker reports and the watchdog's waiting reminders.

**Configuration and teardown are user operations.** The hook and CLI deny `ib config` and `ib nuke` to the system coordinator. Use `ib retire` for agent teardown.

**Protected Codex operations.** Repository registration, peer and Telegram access changes, agent-type initialization, local usage import, the dashboard, and acting on another agent's questions remain operator operations for Codex and LM Studio. Internal launch, hook, and sandbox helpers are reserved for the harness.

**Codex startup failures.** The initial Codex or LM Studio pane waits while `ib` binds its identity and configures tmux to retain it on exit. The launcher then sends the path to a private temporary script to that exact pane. Sending the path avoids truncation of the Codex arguments during shell startup. Once the prompt, hooks and native process are verified, the launcher restores inherited tmux exit behavior. After tmux reports a new pane, a launch failure triggers a best-effort dump before cleanup. The dump includes the error, the visible screen and up to 200 history lines from the original pane, the pane process's exit status or signal when available, and the recorded startup handshake state. The private `coordinator-codex-startup-fail-*.log` file is saved beside `watch.log` and excludes the launch nonce. `watch.log` records the file path, and the launcher reports a storage error if it cannot save the dump. A failed resume still attempts a fresh launch. Failures before tmux reports a pane, including preflight errors, surface through the normal startup error message.

**`ib bounce` is system-coordinator-only.** It quits `ib watch` and restarts the system coordinator (§12.1.2), so the same check denies it to every caller that is not `@system`.

**Peer discovery.** The user and the system coordinator can run exactly `ib peer list`. Every other agent is denied all `ib peer` forms. The hook reserves all other forms for the user, including bare `ib peer`, unknown subcommands, and any extra arguments or flags after `list`. It checks literal shell words before the `@system` bypass and treats a quoted message that mentions `ib peer` as data. The CLI checks expanded arguments before help or subcommand dispatch. It verifies the system coordinator or checks for an operator's process ancestry. Operator commands can run without a terminal, and `attach` can run inside the dashboard's detached tmux session. An inconclusive caller check is a refusal. Type permissions can narrow access, for example with `Bash(ib peer list)` in `permissions.deny`, which also covers equivalent quoting and spacing. An allow entry cannot grant a form the command policy denies. A bare or null YAML permission field contributes no rules. Policy reads skip first-run file installation and refuse access when a configured layer cannot be loaded.

- `ib peer id` prints this install's id on one line: the ed25519 public key as 64 lowercase hex characters. The key is `~/.itsybitsy/peer/secret.key` (the 32 secret-key bytes as hex, mode 0600, in a 0700 directory). When missing, it is published by linking a complete private key from sealed staging. A losing creator reads the published key.
- `ib peer list` reads `~/.itsybitsy/peer/peers.json` and prints each pairing's stored name, clean machine name, full public id and `pairedAt`, or `No paired peers.` It reads no identity key and writes nothing. Use a name from `MACHINE` in `ib send <machine>/@system` when the peer is connected. A stored name beginning with the reserved `@` prefix has no send address and shows `—` in that column. `ib list` shows connected peers' agents (§9.3).
- `ib peer remove <name|id>` removes one peer by exact full id or exact name. A name that several peers share removes nothing, fails, and lists their ids. Removal is one-sided. A running `ib watch` refuses the removed peer's next request, even on a connection it already has (§20.4).
- `ib peer attach <peer>/[<repo>/]<agent>` attaches the terminal to an agent's tmux session on a paired peer, through the endpoint-owning `ib watch` (§20.4 **Remote terminal**). `<peer>` is a full id or a name, compared in clean form (§17.1 **Clean names**), so `laptop-b` and `"Laptop B"` both name a peer paired as `Laptop B`. Its messages use the stored name (`Laptop B is disconnected`). It needs an interactive terminal and exits 0 when the remote tmux client exits 0.

None of them load the iroh addon. `ib peer id` derives the id from the key with `node:crypto`. Pairing happens only in `ib watch`, so there is no `ib peer add`.

**`ib export-logs` is for the user and the system coordinator.** `ib export-logs [<machine>] [--out <dir>]` copies the `ib watch` log files of this machine and of every paired peer, or of `<machine>` only (a paired peer's name, compared in clean form so `adams-laptop` and `"Adam's Laptop"` both work, §17.1 **Clean names**, or its full id), into one directory (§20.4 **Watch log copies**). The same check denies it to every agent except `@system`, with a reason that says to ask the user. It reads shell words, so a message that only mentions it is not denied.

- An unknown name, or one several peers share (the error lists their ids), fails before anything is written, as does a usage error.
- The default directory is `~/.itsybitsy/log-exports/<UTC stamp>/` (`20261125T180312Z`, then `-2`, `-3`… when that is taken), mode 0700. `--out <dir>` writes elsewhere; the directory is created when missing and must otherwise be empty.
- Each machine gets a directory with its available `watch.log`, `watch.log.1`, `watch.log.2`, `system-coordinator-state.json` and `telegram-name-status.json` files (§20.4 **Watch log copies**), byte for byte, mode 0600. Its name is the machine's clean name (a peer's `cleanPeerName`) with every run of characters other than letters, digits, `.`, `_` and `-` turned into one `-`, and leading and trailing `-` and `.` dropped (`adam's laptop` → `adams-laptop`). An empty result uses the peer's short id, or `this-machine` for this machine (as when its name cannot be read). A name already taken, ignoring case (`export.txt` included), gets `-<short id>` added, or `-this-machine` for this machine, and if that is taken too, `-2`, `-3`… in its place.
- `export.txt` has one block per machine and states only facts known when it is written: the clean name, the full id (this machine's derived from `secret.key`, which is read but never created; `none (<path> does not exist)` without one), the `ib` version, each file's size in bytes, and when it was copied. A peer's block also has the machine name it reports, when it read its files (its clock), this machine's send, header and completion times, and `peer clock − local clock: +0.402 s (± 0.100 s)`: the peer's `now` minus the midpoint of the send and header times, with half that interval, rounded up to the millisecond, as the bound, since the peer read its clock between the two. A peer that was not fetched has `not fetched: <error>` with the exact error. An unreadable `peers.json` adds `paired peers: not read: <error>`. It is written as the export runs: the header and this machine's block (and any `paired peers` line) once this machine's files are copied, before any peer is asked, then each peer's block, after its files, as soon as that peer's outcome is known, so blocks follow the order outcomes arrive in. An export stopped midway, such as by a Bash tool timeout, keeps every machine's files and block written by then.
- It prints `Exported to <dir>`, `<machine> (this machine): N files, X MB`, and one line per peer: `<name>: N files, X MB` or `<name>: not fetched: <error>`, each machine by its clean name. This machine's files are always copied unless reading them fails. Peers need this machine's endpoint-owning `ib watch`; without one, each reports `not fetched: no ib watch holds this machine's peer endpoint`. It exits 1 when any peer was not fetched, or this machine's copy or `peers.json` failed, else 0.
- It does not load the iroh addon.

**Changing `ib notes` is coordinator-only; reading is not.** `ib notes show|set|clear <repo>` (§9.3) reads and replaces a registered repo's notes. Every agent may read them: `ib notes show`, `-h`/`--help` right after `notes` or after `show`, and a bare `ib notes` are allowed. Every other `ib notes` invocation, `set` and `clear` included, is denied to every agent that is not a coordinator: `@system`, or a caller whose own `meta.json` has `agentType: repo-coordinator` (which no agent can write). The check is an allowlist because the verb is the second word after `ib`. The literal-command check applies only to the first word after `ib`, and the chained-command check allows parameter expansion and heredocs. So `ib notes ${X:-set} <repo> <text>` runs `set`, and so does `ib notes <<show set <repo> <text>`, where `show` is the heredoc's delimiter. The shell token right after `notes` must therefore be, as a whole, the literal word `show`, `-h` or `--help`; any other token is denied, as is `ib notes set --help`. Workers and managers get a reason that says to report to their manager instead. It reads shell words, so a message or quoted-heredoc body that only mentions `ib notes` is not denied. Any coordinator may change any registered repo's notes. A human at the CLI is not affected. `ib notes set` and `clear` write `~/.itsybitsy/repos.json` (through a temporary file beside it), which the shipped `_all.md` kernel floor does not grant, so a kernel-sandboxed per-repo coordinator gets `could not save the notes` (exit 1); `ib notes show` works there. An installed `repo-coordinator.md` and `system-coordinator.md` get the `ib notes` line by hand; there is no migration.

**Reading `secret.key`.** The embedded `_all.md` denies `~/.itsybitsy/peer/secret.key` to every agent, `@system` included. The kernel enforces this for every spelling of the path in sandboxed agents. The general path hook covers file tools and Bash paths its scanner resolves, including absolute paths and paths written with `~` or `$HOME`. Relative Bash tokens can miss that scanner in unsandboxed sessions, including Claude's `@system` session. Codex and LM Studio system coordinators also check file operands resolved against the coordinator home, so `ib tgsendfile peer/secret.key` is denied. The scanner gap predates peering and applies to every `paths.deny` entry, including `sealed/`.

**Writing under `peer/`.** No shipped agent type lists `~/.itsybitsy/peer/` in `paths.allowWrite`, so a worktree agent cannot write there. `@system`'s worktree root is all of `~/.itsybitsy`, so for `@system` the protection is `peer/` on its protected write list (`systemProtectedWritePaths` in `src/hooks/agent-path.ts`, §6.1 step 6). The denial reason names the path and directs the coordinator to the user for peering changes. That list stops:

- file tools;
- redirects with a space before the target, or at the start of the command;
- `tee`;
- `sed -i`.

Two other forms are stopped only by the coordinator shell-metacharacter gate in the intercept-task hook (`findShellMetachar`, §12.2.4):

- a redirect glued to the word before it, as in `ib list>~/.itsybitsy/peer/peers.json`;
- a writer chained after an allowed command, as in `ib list; cp x ~/.itsybitsy/peer/peers.json`, or the same with `mv`, `touch` or `rm`.

If that gate is ever relaxed, `@system` can write under `peer/` again, and so can add a trusted peer.

#### 12.1.4 Display

**Agent tree**: The system coordinator appears as the **first entry** in the agent tree, before all repo headers. It uses a special icon (`◆`) and displays as:

```
◆ coordinator  running  5m
▾ itsybitsy
  ⚙ agent-a1b2c3d4   running  2m
▾ muse-ios
  ⚙ agent-c9d0e1f2   complete  1h
```

Per-repo coordinators are not shown as tree rows (see §12.2.5) — they are surfaced via REPO mode when the repo header is selected.

**Layout when system coordinator is selected**: When the system coordinator is selected in the agent tree, the layout changes:

- **Sidebar** shows the normal two-section layout: agent tree (top) + info panel (bottom). The coordinator's only sidebar presence is its row in the agent tree; its tmux output never shows in the sidebar.
- **Main area** (middle + right panes) merge into a **single full-width view** that toggles between two modes via `n`/`p`:
  - **TMUX view** (default): Live coordinator tmux output at full width, with input field at the bottom when the coordinator panel has focus (see §13.4). Supports scrollback via `;`/`l` keys.
  - **DASHBOARD view**: A scrollable, read-only system dashboard showing a detailed agent overview table.
- **Focus cycling**: Tab cycles `agent-tree` → `info` → `coordinator` → `agent-tree`. The `coordinator` target represents the main area content (tmux pane in TMUX view). In DASHBOARD view, `;`/`l` scrolls the table regardless of focus.
- **View mode reset**: `coordinatorViewMode` resets to TMUX only when *entering* coordinator mode (transition detection via `currentAgentKey`), not on every watcher tick. This ensures the user's view choice persists.

**System dashboard contents** (shown in DASHBOARD view, rendered as a scrollable table):

| Column | Width | Source |
|--------|-------|--------|
| Repo | 15 chars | Repo basename from registry |
| Agent | 20 chars | Agent ID (or "coordinator") |
| Role | 5 chars | `mgr` / `wkr` / `coord` |
| State | 12 chars | Color-coded agent state |
| Model | 8 chars | Model name from meta.json |
| Age | 6 chars | Human-readable age (e.g., `2h`, `3d`) |
| Summary | remaining | First line of summary or prompt |

Rows are grouped by repo (with repo header rows). Coordinators appear first within each repo group. The dashboard supports vertical scrolling via `;`/`l` keys (1 row per keypress, matching the tmux pane scroll increment).

**Narrow-terminal fallback**: If the available width for the system dashboard is less than 80 columns, the Summary column is hidden. If less than 60 columns, the Model and Age columns are also hidden. Column widths are fixed — no proportional scaling.

```
TMUX view (default when coordinator selected):
┌──────────────────────────────────────────────────────────────────┐
│ ib — agent dashboard                                            │
├──── Agents ──────────────────┬─── System Coordinator  TMUX ─────┤
│ ◆ coordinator  running  5m  │ coordinator tmux output           │
│ ▾ itsybitsy                  │ ...                               │
│   ⚙ agent-a1b2  running 2m  │                                   │
│ ▾ muse-ios                   │                                   │
│   ⚙ agent-c9d0  complete 1h │                                   │
├──── Info ────────────────────│ > input field█       [Send]       │
│ System Coordinator           │                                   │
├──────────────────────────────┴───────────────────────────────────┤
│ status bar                                                       │
└──────────────────────────────────────────────────────────────────┘

DASHBOARD view (toggle with n/p):
┌──────────────────────────────────────────────────────────────────┐
│ ib — agent dashboard                                            │
├──── Agents ──────────────────┬─── System Coordinator  DASHBOARD ┤
│ ◆ coordinator  running  5m  │ REPO         AGENT          ROLE  │
│ ▾ itsybitsy                  │ itsybitsy    itsybitsy       coord │
│   ⚙ agent-a1b2  running 2m  │ itsybitsy    agent-a1b2c3d4  wkr  │
│ ▾ muse-ios                   │ muse-ios     muse-ios        coord │
│   ⚙ agent-c9d0  complete 1h │ muse-ios     agent-c9d0e1f2  wkr  │
├──── Info ────────────────────│                                   │
│ System Coordinator           │                                   │
├──────────────────────────────┴───────────────────────────────────┤
│ status bar                                                       │
└──────────────────────────────────────────────────────────────────┘
```

Per-repo coordinators are not shown as tree rows in the sidebar. They DO appear in the DASHBOARD-view system overview table (which lists all agents including coordinators), and are surfaced in the main area when their repo header is selected (REPO mode, §8.11, §12.2.5).

When any other agent or repo header is selected, the layout reverts to the normal two-section sidebar (tree + info) with the standard split-pane main area.

The system coordinator panel uses its own `TmuxPoller` instance (separate from the agent tmux poller) to capture output from the `ib-coordinator` session at ~1s intervals.

#### 12.1.5 Session Start Context

The system coordinator boots like every other agent type. Its prompt body comes from the markdown body of `~/.itsybitsy/agent-types/system-coordinator.md` (auto-restored on first run from the embedded copy of `docs/agent-types/system-coordinator.md`) and is delivered via the SessionStart hook's `additionalContext` on **every** session start (fresh AND resume). The `claude` launch command takes no positional prompt arg, and no `coordinator-prompt.txt` is written to disk.

The `ib hooks session-start @system` hook (§12.1.7) builds a `SessionContext` with `agentType: "system-coordinator"` and runs `generateInstructions(ctx)`. That path:
- Prepends `_all.md`'s markdown body (always — `_all.md` applies to every agent).
- Skips `_non_coordinator.md` (whose body covers commit-message etiquette and other things irrelevant to `@system`, which has no Write/Edit/git access).
- Wraps the resulting content in `<itsybitsy>…</itsybitsy>` (the wrapper is added by `generateInstructions`, not by the markdown file).

After the wrapped instructions, on a `startup` or `resume` session start, the hook appends a bounce note when `~/.itsybitsy/coordinator-bounce.json` exists (§12.1.2), and deletes the file.

Users can customize the prompt by editing `~/.itsybitsy/agent-types/system-coordinator.md`. The change takes effect on the next coordinator session start.

The [default system prompt](docs/agent-types/system-coordinator.md) covers cross-repo coordination, watchdog reminders and check-ins, peer log export, and `ib bounce`. The Codex SessionStart hook supplies this role and bounce context to Codex-backed sessions.

An installed `system-coordinator.md` gets the `ib export-logs` paragraph by hand; there is no migration. The embedded files are written only when `~/.itsybitsy/agent-types/` is first created (`ensureAgentTypesDir()`), and `ib init-types` restores only missing files, so an existing install keeps its prompt without the paragraph.

#### 12.1.6 Watchdog Behavior

The system coordinator does **not** have a standard watchdog. It is not a regular agent — it has no agent directory, no meta.json, and no agent ID in the ib system. Instead:

- No watchdog process is spawned for the system coordinator
- Its Stop hook never nudges and never asks for a `WAITING` or `I HAVE COMPLETED THE GOAL` marker. A Stop simply means it is **waiting**, and the hook records that in `~/.itsybitsy/system-coordinator-state.json` (`src/system-coordinator-state.ts`). `UserPromptSubmit` records `running` in the same file. Claude uses `ib hook-status @system` and `ib hook-mark-running @system`; Codex and LM Studio use the same file, written from the `stop` and `user-prompt-submit` events after the launch and session checks pass.
- **State detection** (checked in order):
  1. Tmux session `ib-coordinator` does not exist → `stopped`
  2. "Compacting conversation" in the last 10 logical lines of tmux output → `compacting`
  3. Rate limit patterns in the last 12 logical lines of tmux output → `rate_limited`
  4. Last recorded hook was a Stop, and the pane shows no background tasks → `waiting`
  5. Otherwise → `running`
- Only `ib watch`'s displayed state uses step 4. Autoprompts and outbox delivery keep reading the pane-derived `running`, so showing `waiting` never changes when they fire. The state file is cleared when the session is seen `stopped` and when the coordinator is cleared or discarded. A session that has not run a turn yet shows `running` until its first Stop.
- The system coordinator has no `complete` state — it runs indefinitely.
- If the system coordinator session dies unexpectedly, the main area TMUX view shows "Session stopped — press R to restart". The `R` key (same as agent resume) triggers `restartSystemCoordinator()` when the system coordinator is selected — a **resume**-based restart that continues the prior transcript. Typing `/restart` or `/respawn` into the coordinator chat box or the `s`-key send dialog is different: it does a **FRESH** restart (`restartSystemCoordinatorFresh()`, cleared marker → no resume), matching the Telegram `/restart` dispatch (§4).
- The system coordinator is expected to run indefinitely — it is never nudged to complete

For Codex and LM Studio, the watcher uses a verified launch and the Codex pane to determine readiness and state. The system outbox holds input during startup, busy turns, and unsent drafts, then drains when an idle composer is available. Context-based autoprompts use the Codex context gauge with the recorded session ID.

During Claude startup, the launcher recognizes the shared startup markers. A resumed session can show the idle input box after its startup markers have scrolled out of the capture. The launcher also accepts this input box when the pane tail is clear of startup and permission prompts. Readiness triggers launch pane registration (§20.4).

#### 12.1.7 Hook Installation

The Claude system coordinator's `~/.itsybitsy/.claude/settings.local.json` includes all six agent hooks (§6), all keyed to the `@system` sentinel agent ID:

- `PreToolUse` → `ib hook-check-path @system` (path isolation — `~/.itsybitsy/` is its own worktree, so cross-agent and main-repo blocks are no-ops; the allow-list check still runs. The state-write side effect from §6.1 is skipped for `@system` because there is no `meta.json` to write to.)
- `PreToolUse` → `ib hooks intercept-task` (intercepts Task/Agent/TaskCreate, denies AskUserQuestion, blocks shell metacharacters and `--output` in coordinator Bash commands per §12.2.4)
- `PermissionRequest` → `ib hook-permission-denied @system` (denies the request and logs it to `~/.itsybitsy/agent.log`)
- `UserPromptSubmit` → `ib hook-mark-running @system` (records `running` in the system turn-state file)
- `SessionStart` → `ib hooks session-start @system` (delivers `system-coordinator.md`'s markdown body, prefixed with `_all.md`, via `additionalContext` on every session start — see §12.1.5)

The `Stop` hook records the `waiting` turn state (§12.1.6) when Claude finishes responding. `StopFailure` runs the same command when an API error ends a turn. The dashboard and Telegram typing both use the recorded turn state. Claude Code versions before 2.1.335 reject `Interrupt`, so coordinator settings omit it. After a manual interrupt, the dashboard can still show `running` and an active Telegram bridge can keep refreshing its typing indicator until the turn state becomes `waiting` or is cleared. Each Claude coordinator launch rewrites the settings file, clearing any previously generated `Interrupt` entry. The pane-derived states come from `detectSystemCoordinatorState()`. The `@system` sentinel is the system coordinator's identity at every hook callsite; it is not a valid agent ID per `isValidAgentId()` (it begins with `@`), but the four hook entry points (`hook-check-path`, `hook-permission-denied`, `hook-mark-running`, and the optional `agentIdArg` of `hooks session-start`) accept the literal `@system` because it is hardcoded into the coordinator's settings file by `writeCoordinatorFiles()` and is not user input. `ib hook-status @system` writes the `waiting` turn state and prints `waiting`; it reads no meta.json.

**Bot display name.** At launch, `ib watch` reads the configured Telegram bot's current display name and removes any trailing 🟢, 🟡 or 🔴 status dots (`src/channels/bot-name-status.ts`). It calls `setMyName` only when there is a suffix to remove. If Telegram refuses the request, the watcher retries after backoff. Backoff starts at one minute and doubles to six hours, or uses Telegram's `retry_after` when longer. The deadline persists across restarts in `~/.itsybitsy/telegram-name-status.json`.

To pick up the new hook configuration after upgrading, select the system coordinator in the dashboard and press `R` to restart and resume the conversation. `ensureSystemCoordinator` only writes `settings.local.json` when the tmux session is absent.

#### 12\.1.8 Kernel Sandbox

The global `@system` coordinator remains unsandboxed in this staged rollout. Its launch path and hook-based protections are unchanged. Restarting it does not apply a kernel profile.

Default-enabled `sandbox-exec` wrapping applies to ordinary repository agents and per-repository coordinators, with explicit type overrides. Global coordinator sandboxing is deferred until after that rollout has been exercised; the unfinished implementation and review findings are preserved in the retired `sandbox-system-launch` agent archive. Safe launch adoption, configuration protection, and cleanup across overlapping launches remain follow-up requirements.

### 12.2 Per-Repo Coordinators

#### 12.2.1 Purpose

Per-repo coordinators use Claude, Codex, or LM Studio to coordinate work within one repository. They inspect the main checkout and manage workers through `ib`. The coordinator's tool policy allows repository reads and authorized `ib` lifecycle operations and denies direct edits.

#### 12.2.2 Identity

Per-repo coordinators are stored in `.itsybitsy/agents/` like regular agents, but with distinguishing characteristics:

- **Agent ID**: The repo folder name (the basename of the repo path), with every character outside `[A-Za-z0-9_-]` replaced by `_` and case kept: `itsybitsy` for `/Users/adam/Developer/itsybitsy`, `adamwulf_me` for `~/Developer/html/adamwulf.me`, `My_Repo` for `My Repo`. A folder name that is already a valid agent ID is used unchanged. `coordinatorIdFromFolderName(folderName)` in `src/coordinator.ts` does the replacement, and `getCoordinatorAgentId(repoPath)` applies it to `basename(repoPath)`; every place that derives a coordinator ID from a folder (spawn, the collision check below, the registry's folder rule in §9.2, the `@<coordinator-id>` spawner sentinel in §12.2.3) goes through them. The replacement is needed because `isValidAgentId` and `isValidTmuxSession` accept only `[a-zA-Z0-9_-]+`, so a dotted ID could not be sent to, and tmux itself turns `.` into `_` in a session name. Only one coordinator per repo. The agent directory is `.itsybitsy/agents/<coordinator-id>/` (matching the standard `agents/<id>/` convention). Using this ID means standard agent ID resolution (§4.1) naturally routes `ib send <coordinator-id>` to the per-repo coordinator — no special addressing logic needed. If a non-coordinator agent already has the coordinator ID as its ID (collision), a random 4-char hex suffix is appended (e.g., `itsybitsy-a3f1`). **Reserved name**: The name `coordinator` is reserved for system coordinator addressing (§12.3.1). Repos with basename `coordinator` are rejected at registration time (`ib add`, §9). As a secondary guard, `newAgent()` also rejects any agent with ID `coordinator`.
- **Type**: `"agentType": "repo-coordinator"` in meta.json (`REPO_COORDINATOR_TYPE`) is what identifies a per-repo coordinator. Every coordinator check (tree filtering, `checkCoordinatorExists`, `@coordinator` / `@<repo>` resolution, hooks, reset) compares this string. There is no separate `coordinator` flag in meta.json.
- **Tmux session naming**: Standard convention: `itsybitsy-<repo-id>-<agent-id>` (where `<agent-id>` is the coordinator ID above, e.g. `itsybitsy-1a2b3c4d-adamwulf_me`)
- **Checkout**: The coordinator uses the repository's current checkout and branch.

#### 12.2.3 Lifecycle

**Creation**: Per-repo coordinators are created via `ib new-agent --type repo-coordinator`. This:

1. Uses the coordinator ID from the repo folder name as the agent ID (via `getCoordinatorAgentId(repoPath)`, §12.2.2)
2. Records `agentType: "repo-coordinator"` in meta.json, which is what marks it as a coordinator
3. Uses coordinator-specific permissions (§12.2.4)
4. Uses coordinator-specific session start context (§12.2.6)
5. Does NOT set a `--manager` — coordinators are top-level agents
6. Coordinators work in the main checkout. A Codex-backed launch keeps generated hook and runtime configuration in the coordinator's agent directory. Process ancestry distinguishes its calls from other sessions in that checkout. Its workers fork from the checkout's HEAD and retain the coordinator as their manager.
7. Defaults to the model resolved by walking `~/.itsybitsy/agent-types/repo-coordinator.md` `model:` > `~/.itsybitsy/agent-types/_all.md` `model:` > `claude:opus` when no explicit `--model` is provided — overridable with `--model <model>` on `ib new-agent --type repo-coordinator`. The user's global `model` config key is NOT consulted on the coordinator path (see §12.5).
8. Otherwise follows the standard agent creation flow (§1.1)

**One-per-repo constraint**: `checkCoordinatorExists(repoPath)` scans all agent directories in `.itsybitsy/agents/` for any agent with `agentType: "repo-coordinator"` in meta.json. If a coordinator already exists, `ib new-agent --type repo-coordinator` prints `"Coordinator already exists for <repo-name>"` and exits 0 (idempotent no-op). If a non-coordinator agent already has the coordinator ID (§12.2.2) as its ID (collision), a random 4-char hex suffix is appended to the coordinator's ID. There is exactly one coordinator per repo, never more. Archived coordinators (in `.itsybitsy/archive/`) do not block creation — "active" means a directory in `.itsybitsy/agents/` (not `.itsybitsy/archive/`). A stopped or paused coordinator whose directory is still in `agents/` DOES block creation — only archiving removes the block.

**No auto-spawn on watch startup**: Per-repo coordinators are NOT auto-spawned when `ib watch` launches. Only the system coordinator is auto-spawned (§12.1.2). Per-repo coordinators are created manually via one of: (a) `ib new-agent --type repo-coordinator` from the CLI, (b) pressing `R` on a repo header in the TUI (which spawns a coordinator if none exists, or resumes a stopped one), or (c) the system coordinator running `ib new-agent --type repo-coordinator` from within a repo directory.

**Auto-close on exit**: When `ib watch` exits, per-repo coordinators are paused (§1.5 — kill Claude process + tmux session, preserve worktree/meta.json/branch; paused coordinators show as `stopped` in state detection since their tmux session no longer exists) **only if** no other `ib watch` instance is running. This uses the same PID-based `~/.itsybitsy/coordinator.refs` file used by the system coordinator (§12.1.2) — a single shared file governs both the system coordinator kill and all per-repo coordinator pauses. When no live PIDs remain, the system coordinator session is killed and per-repo coordinators across **all registered repos** (from `~/.itsybitsy/repos.json`) are paused. If other instances remain, all coordinators are left running. An `ib bounce` exit (§12.1.2) kills the system coordinator session but never pauses per-repo coordinators.

**Reset and rehire.** `ib resume <coordinator-id>` and `R` on the repo header reset an existing coordinator using the current agent type settings. `R` creates a coordinator if the repo has none. `ib rehire` restores an archived coordinator and resumes its recorded session and model. A fresh or resumed Codex-backed coordinator verifies its live SessionStart and UserPromptSubmit hooks before it receives the initial task or queued messages. An authenticated session change updates the saved ID for later rehire.

Codex-backed startup uses the socket, tmux server PID, pane ID, wrapper PID, and launch ID returned or established at launch. Tmux checks that binding before staging or pasting a prompt, submitting it, or closing a failed pane. Initial tasks and resume nudges pass through the multiline terminal input sanitizer. An unexpected folder-trust prompt fails startup. A failed launch record remains stopped for reset if it still belongs to the failed launch.

**Children**: Agents spawned by a per-repo coordinator (via `ib new-agent --type worker` from within the coordinator's session) will have `manager: "<coordinator-id>"` in their meta.json (the coordinator's agent ID, §12.2.2). This means `buildAgentTree()` will correctly parent them under the coordinator, and `ib nuke <coordinator-id>` will recursively kill them. An agent a coordinator spawns records `spawned_by.agent_id: "@<coordinator-id>"` with `repo_path` set to the coordinator's repo. That `@`-sentinel is built with `getCoordinatorAgentId` too, because the ownership gate in `checkManagerCommandAccess` (`src/hooks/agent-path.ts`) grants a spawner's rights to the caller only when it is that repo's coordinator and its ID equals the sentinel's name. The sentinel is not an `ib send` address: `@<name>` resolves registry names and nicknames (§12.3.1), and for a dotted folder those differ from the ID (coordinator `adamwulf_me`, repo `adamwulfme`). So where the session-start hook tells a child how to reach a coordinator spawner (the built-in instructions of an agent with no `agentType`), it prints `ib send @<registry name>` of `spawned_by.repo_path`, or the bare coordinator ID when that repo is not registered. The address is shell-quoted when it needs it (`suggestedAddress`), since a registry name taken from a folder before names were validated can hold a space: `ib send '@my site' "message"`.

**Retiring/Archiving**: Per-repo coordinators follow the standard retire/archive flow (§1.4, §1.7). `ib retire <coordinator-id>` retires only the coordinator itself (standard §1.4 behavior). To recursively tear down a coordinator and all its children, use `ib nuke <coordinator-id>` (§1.8). The `manager: "<coordinator-id>"` field in children's meta.json links them to the coordinator for the nuke traversal.

**Expanded same-repo authority**: Per-repo coordinators may run `ib retire` and `ib rehire` on ANY non-coordinator agent within their own repo, regardless of the target's `manager` field. This is enforced in `checkIbCommandAccess` (src/hooks/agent-path.ts) by checking that the caller's own meta.json has `agentType: "repo-coordinator"` before falling back to the standard manager/spawner check. The other manager-relationship operations (`merge`, `resume`, `pause`) still require the standard manager/spawner relationship. `nuke` is **not** available to coordinators (or any agent) at all — it is a user-only command (§1.8). Cross-repo `retire`/`rehire` is not permitted through this coordinator bypass. Coordinators cannot retire or rehire other coordinators via the bypass.

#### 12.2.4 Permissions

Manager-only command gates use §12.3.1 with the hook caller’s cwd. For an agent in a worktree, the Claude path hook binds the caller to a registered repo before it checks the command. Direct CLI resolution can use an unregistered worktree's repo for a bare address. They check the manager within the selected agent’s repo and the spawner against its recorded repo path. The hook requires a literal manager-only verb and target and honors command help after the unconditional restrictions. Targeted `ack` also admits the target’s repo coordinator, or the system coordinator for a target in any registered repo (§8.5.2). Bare `ack` uses the ownership rules in §8.5.2. The system coordinator has system-wide relationship authority for other manager-only commands after target resolution. Ambiguous and remote targets fail for it too.


Per-repo coordinators get a restricted permission set — they can read the codebase and run `ib` commands, but cannot write code:

```json
{
  "permissions": {
    "allow": [
      "Bash(ib:*)", "Bash(git status:*)", "Bash(git log:*)", "Bash(git diff:*)",
      "Bash(git show:*)", "Bash(git ls-files:*)",
      "Bash(pwd:*)", "Bash(ls:*)",
      "Read", "Glob", "Grep", "LS",
      "TodoWrite", "ToolSearch"
    ],
    "deny": [
      "Write", "Edit", "MultiEdit", "NotebookEdit",
      "WebFetch", "WebSearch", "Task", "TaskCreate", "TaskOutput", "Agent", "KillShell",
      "EnterPlanMode", "ExitPlanMode"
    ]
  }
}
```

Key differences from regular agents:
- **No Write/Edit/MultiEdit** — coordinators cannot modify files
- **Unqualified `Bash` NOT denied** — Claude Code's permission resolution removes the entire Bash tool when unqualified `Bash` appears in the native deny list, which prevents qualified allow patterns like `Bash(ib:*)` from working. Instead, only specific Bash patterns are in the allow list; PreToolUse applies authored denies first and explicitly denies non-matching commands before native permission resolution, without surfacing an approval prompt.
- **No Bash(cat:*)/Bash(head:*)/Bash(tail:*)/Bash(grep:*)/Bash(git grep:*)** — shell commands like `cat`, `head`, `tail`, `grep` can write files via shell redirection (e.g., `cat > file.txt`, `grep x file > output.txt`). `git grep` is excluded because its `--open-files-in-pager` flag allows arbitrary command execution (e.g., `git grep --open-files-in-pager=malicious-cmd pattern`). Coordinators use `Read`, `Glob`, `Grep`, and `LS` for file inspection instead — these are Claude Code's built-in tools which cannot perform writes.
- **Has Read/Glob/Grep/LS** — coordinators can read the codebase for context via Claude Code's built-in tools (which cannot perform writes)
- **No Task/Agent** — coordinators spawn sub-agents only via `Bash(ib:*)`, not Claude's built-in Task/Agent tools. This ensures all agents are tracked through the ib system.

**Bash permission pattern and shell metacharacters**: Claude Code's `Bash(<command>:*)` permission patterns match based on command prefix — `Bash(ib:*)` allows any command starting with `ib`. This means a chained command like `ib list && cat secret.txt` would match `Bash(ib:*)` because the full string starts with `ib`. **Mitigation**: The existing `intercept-task` hook (§6) is extended to reject Bash tool calls from coordinator sessions that contain shell-active metacharacters (`;`, `&&`, `||`, `|`, `>`, `>>`, `<`, `` ` ``, `$(`, `$'`, `\n`, `\r`, plus subshell `(...)`) anywhere in the command. Newlines and carriage returns are included because they act as command separators in bash. `$'` (ANSI-C quoting) is included because `$'\x0a'` encodes a newline without using any other blocked characters — bash interprets it as a literal newline at execution time, splitting the command (e.g., `ib list $'\x0a'cat /etc/passwd`). Additionally, the hook blocks `--output` (and `--output=`) in git commands from coordinator sessions — `git diff --output=<path>`, `git log --output=<path>`, and `git show --output=<path>` can write files without shell metacharacters, bypassing the Write/Edit deny. The check is a simple substring match for `--output` in the raw command string when the command starts with `git`. The hook inspects the `command` field from the Bash tool's input JSON — this is the unquoted, uninterpreted command string that Claude generated. **Quote- and heredoc-aware**: the metacharacter check is implemented as a small lexical pass (`findShellMetachar`) that tracks single-quote, double-quote, and heredoc state so literal metacharacters inside `'…'`, `"…"`, `<<'EOF' … EOF`, `<<"EOF" … EOF`, or `<<\EOF … EOF` are allowed — those characters are shell-inert in that context, so blocking them just blocks legitimate message text (e.g. `ib send agent 'replace <NAME> in the `whoami` example'`). Inside double quotes, command substitution (`` ` `` and `$(`) and `$'` ANSI-C quoting remain blocked because they are still shell-active there. Inside an unquoted-delimiter heredoc body (`<<EOF`), `` ` `` and `$(` remain blocked because the body still undergoes parameter and command-substitution expansion. Bare `${VAR}` parameter expansion is allowed because plain parameter expansion cannot run arbitrary code — any `$(` or backtick nested inside `${…}` is still caught when the lexer walks into those characters. zsh flags are the exception (`${(e)…}` evaluates its result as code), so in an unquoted-delimiter heredoc body and inside double quotes only a plain `${…}` is allowed (none of `' " \ { $ (` or a backtick before its `}`); unquoted at top level, the `(` of a flag is already denied as a subshell. When the heredoc terminator line is reached, the newline that ends the terminator line is itself a command separator in bash — any non-whitespace content on the lines after the terminator is rejected as a second command (this closes the bypass where a quoted-delimiter heredoc body would otherwise be followed by an unguarded second command on the next line). For the tab-stripping form `<<-EOF`, only leading TABs are stripped from body lines and the terminator, matching bash semantics — a terminator line indented with spaces does NOT terminate. Forms where the lexer would see a heredoc that the shell does not, and skip a line the shell runs, are denied rather than modelled: an unquoted `#` that starts a word (a comment, so a `<<` after it opens nothing; `a#b` and `$#` are not comments), `$[` quoted or not (old-style arithmetic, where `<<` is a shift), a `<<` inside an unquoted `${…}` (word text there), a double-quoted `${…}` with a quote, backslash, `{`, `$` or backtick before its first `}` (quotes nest inside it, so an inner `"` does not end the string; plain `"${HOME}/x"` and `"${X:-default}"` stay allowed), and a heredoc delimiter word with a `$`, backtick, carriage return, `(` or `)` anywhere, or a backslash inside a double-quoted part (the shell reads `<<$'EOF'` as delimiter `EOF`, not `$EOF`, zsh runs a backtick command there and reads `<<(cmd)` as `<` plus process substitution, and the shell keeps the backslash of `<<"E\OF"`). `heredocBodyRanges`, which blanks heredoc bodies before the path scanners tokenize a command, must be safe on its own, because a Bash command that is not an `ib` command reaches the path scanners without passing `findShellMetachar`. It masks at most one heredoc: the first, and only when its opener is on the first line with code (blank and plain comment lines may come before it), because bash expands an alias defined on an earlier line (`alias c='#'` then `c <<EOF`), which no lexer can follow. It also leaves an unquoted-delimiter body unmasked when it holds `$` or a backtick, since the shell runs those substitutions. It stops and masks nothing after that point at each of these constructs (including a `#` right after an operator, `true;#<<EOF`; a plain comment line with none of `< ' " \` `` ` `` `$ ( {` is skipped instead, since it can open nothing whether or not the shell reads it as a comment), and also at any unquoted `(` (subshells, `$(…)`, arithmetic, process substitution), backtick or `$'`; at a `[` glued to a word (bash reads `x[…]` at a command position as one subscript word, even across lines); at a line continuation glued to a character (one after a blank joins nothing and is skipped, so `gh api … \` + `--input - <<'EOF'` stays masked); at a `$(` or backtick inside double quotes; at a here-string `<<<` or an opener whose delimiter has an unterminated quote; at a quote, backslash, backtick, `$`, `(`, `[`, `#` or second `<<` on the rest of a heredoc opener line; and at a body line ending in `\` in an unquoted-delimiter heredoc. `findShellMetachar` likewise denies a quote or backslash on the rest of an opener line, since a quote left open there runs onto the lines it would read as body. Skipping the construct instead is unsafe: where the shell does open a heredoc, the walk would read its body as commands, and a `<<` in that body would mask the lines the shell runs after the real terminator. This is a defense-in-depth layer on top of Claude Code's prefix matching — the primary trust boundary is that coordinators are Claude agents following instructions, and the hooks catch edge cases where the agent might attempt to circumvent its role. **Security gate**: This intercept-task extension MUST be implemented and deployed before any **per-repo** coordinator goes live — without it, the `Bash(ib:*)` permission has a known bypass via shell metacharacters. The gate was set per-repo-first because the system coordinator is the lower risk: it has no Read/Write/Glob/Grep/LS tools and runs in `~/.itsybitsy/` (not a code repository), so a metacharacter bypass could reach only `ib` commands and the limited filesystem at `~/.itsybitsy/`. The system coordinator is not exempt from the restrictions themselves. It has no meta.json, but its intercept-task hook (installed without an agent id, §12.1.7) resolves it from its cwd through `resolveAgentFromCwd()`, whose synthetic meta carries `agentType: "system-coordinator"`. `isCoordinatorCaller()` treats both coordinator types alike (`isCoordinatorType()`), so `checkCoordinatorBashRestrictions()` applies the same metacharacter, `--output` and git directory-flag blocks to `@system` as to per-repo coordinators.
- **No WebFetch/WebSearch** — coordinators don't need internet access
- **No KillShell** — coordinators don't run long-lived shell processes

These permissions are constructed by a new `buildCoordinatorSettings()` function (parallel to the existing `buildAgentSettings()`). Per-repo coordinator permissions are customized by editing the `permissions.allow` / `permissions.deny` frontmatter in `~/.itsybitsy/agent-types/repo-coordinator.md`. **Merge semantics**: `_all.md` frontmatter entries (applied to every agent type, including coordinators) and the coordinator type file's own frontmatter `allow` entries are appended to the hardcoded allow list. `_non_coordinator.md` is NOT merged for coordinators. The hardcoded deny list always takes precedence — `buildCoordinatorSettings()` enforces this at construction time by filtering out any user-configured `allow` entries that appear in the hardcoded `deny` list before building the final permissions object. Adding `"Write"` to `repo-coordinator.md`'s `permissions.allow` is silently dropped because `Write` is in the hardcoded deny list. This prevents users from accidentally granting write access to coordinators.

Codex and LM Studio repo coordinators use the coordinator policy through Codex PreToolUse. They can inspect permitted paths using single `cat`, `head`, `tail`, and `grep` commands in addition to the existing read-only shell commands. The coordinator shell restrictions and deny-first tool and path checks apply to those calls. Use `ib` for authorized operations such as spawning and merging workers.

The former config keys `permissions.coordinator.allow` and `permissions.coordinator.deny` have been removed; if present in `~/.itsybitsy/config.json`, a deprecation warning is shown at `ib watch` startup directing users to migrate entries into `~/.itsybitsy/agent-types/repo-coordinator.md` frontmatter.

#### 12.2.5 Display

Per-repo coordinators are **not rendered as rows in the agent tree** — `flattenAgentTree()` filters out any agent with `agentType: "repo-coordinator"` before emitting tree entries (src/agents.ts). Only the system coordinator and regular agents appear as selectable rows. The repo header itself is the access point for the per-repo coordinator: selecting it surfaces the coordinator in the main area (see below). The system coordinator is the only coordinator shown directly in the tree:

```
◆ coordinator       running  5m       (system coordinator)
▾ itsybitsy
  ⚙ agent-a1b2c3d4   running  2m
  ⚙ agent-e5f6a7b8   waiting  10m
▾ muse-ios
  ⚙ agent-c9d0e1f2   complete  1h
```

When a repo header is selected, the dashboard locates the per-repo coordinator (`watcher.lastAgents.find(a => a.repoPath === ... && a.meta.agentType === REPO_COORDINATOR_TYPE)`) and wires it up: the pane mode auto-switches to REPO (§8.11, §8.13), and the main area renders at full main width (`mainWidth`, the same width the system coordinator uses — see §13.8). The repo info summary occupies the top portion and the per-repo coordinator's tmux output occupies the bottom portion of the full main area. Choosing an agent or the system coordinator afterward restores the previous pane mode and the standard split-pane layout. The per-repo coordinator's tmux session is sized to `mainWidth`, matching the system coordinator's width — it is not a right-pane-scoped view.

#### 12.2.6 Session Start Context

Per-repo coordinators are typed agents (`agentType: "repo-coordinator"` in meta.json), so the session-start hook composes their `<itsybitsy>` block from the type files like any other typed agent (§6.3.1): the `_all.md` layer body, then the `repo-coordinator.md` body. The `_non_coordinator.md` layer is skipped. The stock `repo-coordinator.md` body covers:

- Role identification and purpose (read code, coordinate workers, don't write code directly)
- Bash rules (single-command enforcement)
- Path isolation (worktree boundaries)
- Git worktree context (branch name, parent branch)
- Command table (`ib new-agent --type worker`, `ib list --manager`, `ib look`, `ib send`, `ib send @system "msg"`, `ib status`, `ib diff`, `ib merge`, `ib merge --keep`, `ib retire`, `ib rehire`, `ib ack`)
- State management (`WAITING` / `I HAVE COMPLETED THE GOAL`)
- Workflow steps (understand codebase → break down tasks → spawn workers → monitor → merge → coordinate)
- Following up on agents (`ScheduleWakeup`, `CronCreate`, `/loop`)
- Agent state reference table

The coordinator is told to send messages to the system coordinator via `ib send @system "message"`. Workers can reach their repo's coordinator via `ib send @coordinator "message"`, or reach the coordinator directly via `ib send <coordinator-id> "message"` (standard agent ID resolution; the ID comes from the repo folder name, §12.2.2).

**Worker session-start context under coordinators**: When the session-start hook detects a worker agent whose `manager` field is a coordinator's agent ID (§12.2.2), it injects both `ib send @coordinator "message"` (to reach the repo coordinator) and `ib send <manager-id> "message"` (for direct manager communication, where `<manager-id>` is the agent's `manager` field from meta.json). Workers can also reach the system coordinator via `ib send @system "message"`.

#### 12.2.7 Watchdog Behavior

Per-repo coordinators currently use the **standard watchdog behavior** — no coordinator-specific modifications are implemented. A watchdog process IS spawned (standard agent lifecycle), and it treats coordinators identically to any other agent.

**Not yet implemented** (future enhancements):
- The watchdog does not yet skip completion nudge for coordinators. Coordinators are expected to run indefinitely while they have active sub-agents, so the watchdog should not nudge them to complete.
- The watchdog does not yet notify the system coordinator when a per-repo coordinator enters `waiting` state with no active children.
- The watchdog does not yet send a completion notification to the system coordinator when a per-repo coordinator enters `complete` state.

### 12.3 Addressing Coordinators

#### 12.3.1 CLI Addressing

Agent commands accept an exact ID or nickname, optionally qualified by machine and registered repo. For sends, `@` also addresses coordinators and teams.

**@-based targets** (checked before agent ID resolution):

| Syntax | Description | Resolution |
|--------|-------------|------------|
| `ib send @system "msg"` | System coordinator | Delivers directly to the `ib-coordinator` tmux session via `tmux send-keys`, identical to how messages are delivered to any other agent (§12.3.3). The `--from` flag value is rendered as a `[sent by agent <id>]:` prefix (or `[sent by @<sentinel>]:` for `@`-prefixed sentinel senders — see §4.1 step 4). Errors with exit code 1 if the coordinator session is not running. Output: `"Sent to system coordinator"` on success. |
| `ib send @coordinator "msg"` | Own repo's coordinator | Detects the current repo from CWD (agent worktree or registered repo root), finds the coordinator agent for that repo (the agent with `agentType: "repo-coordinator"` in meta.json, via `checkCoordinatorExists`), and sends via `tmux send-keys`. Error if CWD is not in a registered repo or agent worktree. Error if no coordinator exists for the detected repo. |
| `ib send @muse-ios "msg"` | Named repo's coordinator | Looks up the repo by name in the repo registry (`repos.json`), finds the coordinator agent for that repo, and sends via `tmux send-keys`. Error if no repo with that name is registered. Error if no coordinator exists for the named repo. |
| `ib send @muse-ios/agent-a1b2 "msg"` | Agent in named repo | Looks up the repo by name, then resolves the agent ID or nickname exactly within that repo. |

**Agent addresses**

| Form | Search scope |
| --- | --- |
| `agent` | Prefer a match in the caller’s local repo, including an agent worktree. Otherwise search all local repos and connected peers. |
| `machine/agent` | Search every repo on the named machine, including when the caller is inside one of its repos. |
| `machine/repo/agent` | Search only the registered repo on that machine. |

A typed machine segment is compared in clean form (§17.1 **Clean names**) with this machine's clean name and each peer's, so `macbook-pro/repo/agent` and `"MacBook Pro/repo/agent"` both name a machine paired as `MacBook Pro`. A segment with no clean form (`!!!/foo`) is still a given machine segment, never read as a bare name, but it matches no machine: `Unknown machine: !!!`, with the segment as typed. Registered repo names match case-insensitively. IDs and nicknames match exactly, with the ID taking precedence within a repo. A search outside the caller’s repo must have exactly one match. For example, `'foo' exists on laptop-a and laptop-b; use laptop-a/foo or laptop-b/foo`. Suggestions and the `exists on` list name every machine by its clean name, so they never need quoting for the machine. If a machine has matches in several repos, each suggestion includes its registered repo name. A machine-wide search fails when the caller cannot list a candidate repo. Use `machine/repo/agent` to select a readable repo. A fully searched scope with no match reports `Agent not found`. Rehire reports the distinct immutable IDs when several retirements share a nickname.

Remote agents participate in resolution through the snapshot in §20.4. A send to a unique remote match uses its peer, registry name and immutable agent id. `<machine>/@system` addresses the paired machine’s system coordinator. `<machine>/@<repo>` addresses the named registry repo’s coordinator on that machine. These coordinator forms apply only to sends. A human outside tmux can also use a machine-qualified agent address for merge, retire, resume or rehire, and for `ib move --check` (§20.4). Other commands addressing remote agents fail with `remote agents are read-only`.

**Reserved name `coordinator`**: The name `coordinator` is reserved and cannot be used as an agent ID. `newAgent()` rejects any attempt to create an agent with the ID `coordinator` — whether via `--name coordinator`, or because a repo's basename happens to be `coordinator` (in coordinator mode). This prevents confusion: if someone types `ib send coordinator` (without the `@`), they get "Agent not found" rather than silently messaging the wrong target. The old `ib send coordinator` special routing is removed — use `ib send @system` instead.

#### 12.3.2 TUI Addressing

- **System coordinator**: Select in agent tree → `s` key to send message, or focus coordinator sidebar panel → type in input field
- **Per-repo coordinator**: Select in agent tree → `s` key to send message (same as any agent)
- Both use the standard TUI input flow — no name resolution needed since selection is explicit

#### 12.3.3 System Coordinator Messaging

All messages to the system coordinator — interactive (TUI) and programmatic (`ib send @system`, watchdog, agents) — are delivered the same way: `tmux send-keys -t ib-coordinator -l "<message>"` followed by a separate `tmux send-keys -t ib-coordinator Enter`. The `-l` (literal) flag prevents tmux from interpreting special key sequences in the message text.

`ib send @system` re-uses the same `sendMessage()` path used for any other agent: the chunked send-keys writes, the post-send Enter, and the `[sent by ...]` prefix when a sender is detected (using the sender rules in §4.1). The only difference is that the synthetic recipient has no agent directory, so the recipient-side log/state writes are no-ops (intentional — the system coordinator has no `meta.json` by design). If the `ib-coordinator` tmux session is not running, `ib send @system` errors with exit code 1 and a message instructing the user to start it (typically by selecting it in the dashboard). Messages are not queued.

**Control character sanitization**: Before sending, all non-printable characters must be stripped: newlines (`\n`, `\r`) to prevent injecting multiple inputs, `\x03` (Ctrl-C) to prevent killing the Claude process, `\x04` (Ctrl-D, EOF), `\x1a` (Ctrl-Z, suspend), and `\x1b` (Escape, which could corrupt terminal state or trigger escape sequences). In practice, strip all characters with code points below `0x20` (this includes tab `0x09`, which is intentionally stripped to prevent unexpected whitespace in messages) and also `0x7F` (DEL). The `-l` flag on `tmux send-keys` prevents tmux from interpreting special key names, but the receiving Claude process would still see control characters in its stdin.

### 12.4 Coordinator Relationship to Regular Agents

#### 12.4.1 Hierarchy

```
User
 └── System Coordinator (ib-coordinator, ~/.itsybitsy/)
      ├── Per-Repo Coordinator (agent ID: itsybitsy, .itsybitsy/agents/itsybitsy/)
      │    ├── agent-a1b2c3d4 (worker, manager: "itsybitsy")
      │    └── agent-e5f6a7b8 (manager, manager: "itsybitsy")
      │         └── agent-f9a0b1c2 (worker, manager: "agent-e5f6a7b8")
      └── Per-Repo Coordinator (agent ID: muse-ios, .itsybitsy/agents/muse-ios/)
           └── agent-d3e4f5a6 (worker, manager: "muse-ios")
```

The system coordinator can spawn per-repo coordinators and can send messages to any agent. Per-repo coordinators can spawn agents within their repo and manage their children. Regular agents follow the existing manager/worker hierarchy.

#### 12.4.2 Agent Tree Integration

The agent tree (§11) shows coordinators integrated with the agent hierarchy:

1. **System coordinator**: Always first entry, before all repo headers. Uses `◆` icon.
2. **Per-repo coordinators**: NOT rendered as tree rows — `flattenAgentTree()` hides them wherever they sit, and their children sit at the root, as a peer's do (§20.5). They are surfaced via the repo header (selecting a repo header auto-switches the main area to REPO mode at `mainWidth` and shows the per-repo coordinator's tmux output there — see §8.11, §12.2.5). `ib list` still lists a coordinator, with its children beneath it (§9.3).
3. **Regular agents**: Listed below their repo header, sorted by creation time (existing behavior).

The `FlatEntry` union type gains a new variant for the system coordinator:

```typescript
export type FlatEntry =
  | { kind: "system-coordinator" }
  | { kind: "agent"; agent: Agent; depth: number; connector: string }
  | { kind: "repo-header"; repoName: string; repoPath: string; hasAgents: boolean };
```

#### 12.4.3 maxAgents

Per-repo coordinators bypass the `maxAgents` check during creation (`ib new-agent --type repo-coordinator` or TUI `R` key) — coordinators are infrastructure, not user tasks. They DO occupy agent directories in `.itsybitsy/agents/` and appear in `ib list` output, but they are **excluded from the agent count** when checking `maxAgents` for regular agent creation. Example: if `maxAgents=10` and there are 3 coordinators, you can still create 10 regular agents (not 7). The system coordinator does NOT count — it is not a regular agent and lives outside any repo.

### 12.5 Coordinator-Specific Config

Each coordinator takes its model from its own agent-type file (the `model:` frontmatter field): the per-repo coordinator from `~/.itsybitsy/agent-types/repo-coordinator.md`, the system coordinator from `~/.itsybitsy/agent-types/system-coordinator.md`. E.g.:

```yaml
---
name: repo-coordinator
description: Read-only coordinator that manages agents without writing code
model: claude:opus
---
```

Both walk the same shape of precedence chain (most-specific wins), each with its own file: per-repo `repo-coordinator.md` `model` > `_all.md` `model` > `"claude:opus"`, and system `system-coordinator.md` `model` > `_all.md` `model` > `"claude:opus"`. The system coordinator never reads `repo-coordinator.md`, and a per-repo coordinator never reads `system-coordinator.md`. The shipped `system-coordinator.md` declares no `model:`, so by default the system coordinator falls through to `"claude:opus"`. `_non_coordinator.md` is by definition not consulted for coordinators, and the user's global `model` config key is intentionally NOT consulted on the coordinator path — the coordinator agent-type file is authoritative, since otherwise a global `model` setting would clobber the coordinator agent-type. A blank `model:` in any layer parses to `undefined` and is skipped, so a more-specific layer with no value does not clobber a real value set by a less-specific layer. Per-repo coordinators can additionally be spawned with `--model <model>` to override. Changing the system coordinator's model requires restarting it (`R` key in TUI when selected, or kill + re-launch `ib watch`) — the agent-type files are read at spawn time.

The former `coordinator.model` config key has been removed; if present in `~/.itsybitsy/config.json`, a deprecation warning is shown at `ib watch` startup pointing to the new location.

Coordinator permissions (allow/deny lists) also live in the coordinator type files' frontmatter (`repo-coordinator.md` for per-repo coordinators, `system-coordinator.md` for the system coordinator), not in the config file. The former `permissions.coordinator.allow` / `permissions.coordinator.deny` config keys have been removed; if present, a deprecation warning is shown at `ib watch` startup.

### 12.6 Affected Files and Modules

The coordinator system touches many modules. This section catalogs the current implementation state.

| Module | Status | Description |
|--------|--------|-------------|
| `src/coordinator.ts` | **Implemented** | System coordinator lifecycle (`ensureSystemCoordinator()`, `releaseSystemCoordinator()`, `restartSystemCoordinator()`), PID-based reference counting, system coordinator permissions/prompt, `sanitizeTmuxInput()`, per-repo coordinator permissions (`buildPerRepoCoordinatorSettings()`), per-repo coordinator prompt (`perRepoCoordinatorPrompt()`), coordinator existence check (`checkCoordinatorExists()`), agent ID generation (`getCoordinatorAgentId()` — the repo basename through `coordinatorIdFromFolderName()`, which replaces every character outside `[A-Za-z0-9_-]` with `_`). No separate `coordinator-settings.ts` — per-repo settings are in this file. |
| `src/agents.ts` | **Implemented** | `{ kind: "system-coordinator" }` in `FlatEntry`. `flattenAgentTree()` prepends system coordinator entry and filters out per-repo coordinators (`a.meta.agentType !== REPO_COORDINATOR_TYPE`) so they do not appear as tree rows under their repo header. |
| `src/ib-commands.ts` | **Implemented** | `newAgent()` extended with `--type repo-coordinator`: takes its ID from the repo folder name (via `getCoordinatorAgentId()`, §12.2.2), records `agentType: "repo-coordinator"` in meta.json, one-per-repo validation via `checkCoordinatorExists()`, model sourced from `repo-coordinator.md` agent-type frontmatter, max-agents bypass, coordinator-specific `settings.local.json` with hooks. No special `ib send` routing — standard agent ID resolution handles everything. |
| `src/hooks/session-start.ts` | **Implemented** | Composes the coordinator's prompt from `_all.md` + `repo-coordinator.md`, skipping `_non_coordinator.md` (keyed on the type name). Worker instructions correctly use manager's agent ID (the coordinator ID, §12.2.2) for `ib send`. |
| `src/hooks/intercept-task.ts` | **Implemented** | `checkCoordinatorBashRestrictions()` blocks shell metacharacters and `--output` in git commands for coordinator sessions. Detects coordinators by type name (`isCoordinatorType()`): `agentType: "repo-coordinator"` in meta.json, or the `system-coordinator` type in `@system`'s synthetic meta. |
| `src/hooks/agent-path.ts` | **No changes needed** | Per-repo coordinators use standard path isolation. |
| `src/hooks/agent-status.ts` | **No changes needed** | Stop hook writes state normally. |
| `src/config.ts` | **Implemented** | Config keys: `coordinator.imessage`, `coordinator.remoteControlName`. (Remote Control enablement for the system coordinator is the `remoteControl:` field of `~/.itsybitsy/agent-types/system-coordinator.md`, not a config key — see §15.) (`coordinator.model` removed — coordinator models live in `~/.itsybitsy/agent-types/system-coordinator.md` and `repo-coordinator.md` frontmatter. `permissions.coordinator.*` removed — per-repo coordinator permissions live in `~/.itsybitsy/agent-types/repo-coordinator.md` frontmatter.) |
| `src/watchdog.ts` | **Not yet modified** | Does NOT have coordinator-specific behavior. Treats coordinators identically to regular agents. See §12.2.7. |
| `src/tui/dashboard.ts` | **Implemented** | System coordinator full-width view with TMUX/DASHBOARD toggle, coordinator lifecycle on startup/shutdown, coordinator restart on `R`, input field routing, per-repo coordinator pausing on exit. |
| `src/tui/agent-tree.ts` | **Implemented** | System coordinator as first entry with `◆` icon. Per-repo coordinators are not rendered as tree rows — they are surfaced via the repo header (REPO mode, §8.11, §12.2.5). |
| `src/tui/agent-actions.ts` | **Implemented** | `R` on repo header spawns or resumes per-repo coordinator via `checkCoordinatorExists()`. |
| `src/tui/focus.ts` | **Implemented** | Coordinator focus order: `agent-tree` → `info` → `coordinator`. |
| `src/tui/pane-manager.ts` | **Implemented** | Full-width view when system coordinator is selected. Per-repo coordinator REPO mode with split pane. |
| `src/watcher.ts` | **No changes needed** | Per-repo coordinators are regular agents detected by fs.watch. System coordinator state polled via `getCoordinatorInfo()`. |
| `src/index.ts` | **Implemented** | `ib new-agent --type repo-coordinator` flag handling. `@`-based routing in `ib send`: `@system` delivers directly to the `ib-coordinator` tmux session via `sendMessage()`, `@coordinator` routes to own repo's coordinator, `@<repo-name>` routes to named repo's coordinator, `@<repo-name>/<agent-id>` routes to specific agent in named repo (§12.3.1). Bare agent IDs use standard `matchAgentById()` with own-repo-first resolution. The resolver itself (`resolveTarget`, `matchAgentById`) lives in `src/resolve-target.ts`, which the send broker (§8.5) also uses; `src/index.ts` re-exports it. |
| `src/auto-compact.ts` | **No changes needed** | Per-repo coordinators get auto-compact as regular agents. System coordinator has no watchdog/auto-compact. |

---

## 13. Focus System

### 13.1 Focus Targets

The TUI has five focusable panels:

| Target | Location | Behavior when focused |
|--------|----------|----------------------|
| `agent-tree` | Sidebar top | `j`/`k` navigate agents, action keys active |
| `info` | Sidebar middle | Read-only info panel; `[`/`]` resize sidebar, `{`/`}` resize height |
| `coordinator` | Sidebar bottom | Input field visible; uses three-level sub-focus (pane → input → send). Dashboard shortcuts work in pane/send sub-focus. |
| `active-agent` | Main area (tmux pane) | Input field visible; uses three-level sub-focus (pane → input → send). Dashboard shortcuts work in pane/send sub-focus. |
| `right-pane` | Main area (right side) | `[`/`]` resize right pane width |

### 13.2 Focus Cycling

- **Tab**: Cycle focus forward through the focus targets in order: `agent-tree` → `info` → `active-agent` → `right-pane` → `agent-tree` → ... (normal mode). In coordinator mode: `agent-tree` → `info` → `coordinator` → `agent-tree` → ...
- **Shift+Tab**: Cycle focus backward.

Tab replaces the previous tree/questions toggle behavior. When in QUESTIONS pane mode, Tab now cycles focus rather than toggling between the tree and the questions list.

### 13.3 Focus Indicators

Each panel shows a visual indicator of its focus state:

- **Focused panel**: Section header/separator title text rendered in **reverse video + bold**; dashes remain dim gray
- **Unfocused panels**: Section header/separator is dim
- **Main area separator**: Left title (agent ID) highlights when `active-agent` is focused; right title (pane mode) highlights when `right-pane` is focused. Dashes are never in reverse video.

### 13.3.1 Panel Resizing

When a panel has focus, `[` and `]` decrease/increase its **width**, and `Shift+[` (`{`) and `Shift+]` (`}`) decrease/increase its **height**.

**Width resizing (`[` / `]`):**

| Focused panel | Steals from |
|---------------|-------------|
| Sidebar (any sidebar panel focused) | Main area shrinks (split pane position is fixed, so the right pane absorbs the change) |
| Agent pane (middle) | Right pane only |
| Right pane | Agent pane only |

Width changes apply in increments (e.g., 5 columns per keypress). Sidebar width is bounded between 30 and 120 columns.

**Height resizing (`{` / `}`):**

Only meaningful for sidebar panels (agent tree, info). Growing one sidebar panel shrinks the other. `{`/`}` when `agent-tree` is focused grows/shrinks the tree by stealing from/giving to info. `{`/`}` when `info` is focused grows/shrinks info by stealing from/giving to tree.

The user's resize is stored as offsets (`heightOffsets.tree` / `.info`, persisted in `layout.json`) from base heights that follow the row count of the tab the sidebar shows (`SidebarComponent.treeItemCount`: the Agents tree's rows plus the Favorites hint row, or the Teams tree's rows) and the terminal height. Each keypress moves one row between the tree and info, so the offsets are a pair (`info = -tree`). `clampSidebarOffsets` bounds the tree offset so the tree keeps ≥ 1 row and info keeps ≥ 1 row (when the terminal has room for an info panel at all), and sets info to match — this also mends an unpaired pair from an older `layout.json`. The sidebar render clamps a copy and never writes it back, so a tree shrunk in one tab keeps its size after a visit to a shorter tab, a smaller terminal, or a restart (`heightOffsets` load as saved). The `{`/`}` keys use the same base and clamped copy (`SidebarComponent.clampedHeights`, which the render uses too), so each keypress changes the rendered height at once; they store the copy only when the key changes a height, so a key the 1-row guard stops leaves the saved offsets alone.

### 13.4 Input Field

When the `coordinator` or `active-agent` panel has focus, an input field appears at the bottom of that panel's tmux output area:

```
│ ...tmux output...       │
│─────────────────────────│
│ > user input here█      │
│─────────────────────────│
```

#### Sub-Focus States

Panels with input fields (`active-agent`, `coordinator`) use a three-level sub-focus system. When Tab moves focus to one of these panels, it enters **pane** sub-focus first — the input field is visible but inactive (no cursor), and all dashboard shortcuts work normally.

| Sub-focus | Input field state | Keyboard routing | Tab action | Shift-Tab action |
|-----------|-------------------|------------------|------------|------------------|
| **pane** | Visible, cursor hidden (`active=false`) | Dashboard shortcuts work normally (`[`/`]` resize, `j`/`k` navigate, action keys) | → **input** | → previous panel |
| **input** | Active, cursor shown (`█`) | All input captured by text field (typing, backspace, Ctrl-A/E/U) | → **send** | → **pane** |
| **send** | Active, `[Send]` highlighted | Enter submits; Escape → **pane**; all other keys fall through to dashboard | → next panel | → **input** |

- **Escape** in **input** sub-focus: clears the input field and returns to **pane** sub-focus (stays on the same panel, does NOT jump to `agent-tree`).
- **Escape** in **send** sub-focus: returns to **pane** sub-focus without clearing input.
- **Enter** in **send** sub-focus: submits the input text. For agents, uses `ib send <agent-id> "<message>"`. For the system coordinator, uses `tmux send-keys -t ib-coordinator -l "<message>"` followed by a separate `tmux send-keys -t ib-coordinator Enter`.
- Supports basic line editing in **input** sub-focus: backspace, Ctrl-A (home), Ctrl-E (end), Ctrl-U (clear line)

The input field takes 3 lines of vertical space: top separator, input line, bottom separator. These lines are subtracted from the tmux output display height.

### 13.5 Keyboard Routing

When a panel with an input field has focus, routing depends on the sub-focus state:

**pane sub-focus** (default when panel receives focus):
- All dashboard keybindings work normally (`[`/`]` resize, `j`/`k` navigate, `p`/`n` cycle pane modes, action keys)
- Tab enters **input** sub-focus; Shift+Tab moves to the previous panel

**input sub-focus**:
- Printable characters, backspace, and line-editing keys go to the input field
- Tab moves to **send** sub-focus; Shift+Tab returns to **pane** sub-focus
- Escape clears input and returns to **pane** sub-focus
- All other dashboard keybindings are **suppressed** — they do not pass through

**send sub-focus**:
- Enter submits the input text
- Escape returns to **pane** sub-focus
- Tab cycles to the next panel; Shift+Tab returns to **input** sub-focus
- All other keys (including `[`/`]` for resize) **fall through** to normal dashboard handling

When `agent-tree` has focus:
- All existing keybindings work as before (j/k navigation, p/n pane cycling, action keys, dialog triggers)
- This is the default focus state on startup

### 13.6 Default Focus

On startup, focus is set to `agent-tree`. This ensures all existing keybindings work immediately without any behavioral change for users who don't use Tab.

### 13.7 Layout Persistence

Panel sizes are persisted across `ib watch` sessions via `~/.itsybitsy/layout.json`. The file stores:

```json
{
  "sidebarWidth": 60,
  "splitPaneLeftWidth": 80,
  "heightOffsets": { "tree": 0, "info": 0, "coordinator": 0 }  // coordinator kept for backward compat, unused
}
```

- **Optional lists.** `pinnedRepoPaths` stores paths for local and shared repo headers. `pinnedRemoteRepoNames` stores lowercased registry names for remote-only headers. Both are arrays of strings. A missing list, a non-array value, or a non-string member drops only that pin list. `favoriteAgentIds` stores fully qualified local and remote agent ids (`<machine>/<repo>/<agent>`, §17.1). A non-array value drops that field. Within an array, only fully qualified ids are kept.
- **Save**: Debounced (500ms) write after any resize operation, pin toggle, favorite toggle, or new agent made from the Favorites tab. The debounce prevents excessive disk writes during rapid resizing.
- **Restore**: On startup, the saved layout is loaded and applied with validation: NaN and Infinity values are rejected, and the widths are clamped to valid ranges (sidebar width [30, 120], etc.). `heightOffsets` load as saved (rounded to integers): their valid range depends on the tab's row count and the terminal height, so the sidebar render clamps a copy instead (§13.3.1).
- **Missing file**: If `layout.json` doesn't exist or is invalid, defaults are used (sidebar 60 cols, default split-pane position, zero height offsets).

### 13.8 Tmux Width Model — PINNED WIDE

**Every TUI tmux window (regular agent, per-repo coordinator, and system coordinator) is PINNED to a single very-wide width, `PINNED_TMUX_WIDTH` (1000 cols, `src/tui/widths.ts`), and is NEVER resized to follow a display pane.** This is a deliberate departure from the earlier "follow-the-pane" model.

**Why the pin.** Claude Code and codex are full-screen TUIs that hard-wrap their transcript at the tmux *window* width with real `\n`. `tmux capture-pane -J` rejoins only tmux's *own* soft-wraps — it cannot un-wrap a program's hard `\n`. So every tmux-window resize forces the TUI to repaint its entire transcript at the new width, baking duplicate + wrong-width frames into scrollback permanently. The old model resized agent windows to `splitPaneLeftWidth` (and coordinators to `mainWidth`) on selection, layout restore, sidebar/divider drags, and terminal resize; a poller `onWidth` callback additionally wrote the tmux-reported width back into `splitPaneLeftWidth` + `layout.json`, racing the selection resize. The width flapped constantly and every flap repainted.

`PINNED_TMUX_WIDTH` = 1000 was verified safe: claude renders its TUI at 1000 without capping (a ~700-char single-line prompt stays a single physical row; the input-box separator chrome spans the full 1000 cols). At this width the TUIs almost never wrap their own prose. (Residual: a single logical line *longer* than 1000 is still hard-wrapped by the CLI at ≤1000 with real `\n` and stays ragged after our reflow — an accepted trade-off.)

**Display reflow is the only width that varies.** The dashboard word-wraps the captured `-J` logical lines to the on-screen pane width at render time (`src/tui/wrap.ts` / `WordWrapCache`): the center agent pane reflows to `leftPaneWidth`; both coordinator panes reflow to `mainWidth`. `splitPaneLeftWidth` and `sidebarWidth`/`mainWidth` are now **display-only** — they govern reflow and the divider position, never the tmux window.

**Links in captured panes.** Display captures also pass `-e`, because that is the only way to read a hyperlink's target out of tmux. Panes still render the CLI's text uncolored: all of its styling is dropped, and only OSC 8 links with a `message:`, `http:` or `https:` target are kept. Any other target keeps its label but loses the link, because a label hides where the click goes and the click runs outside the agent's sandbox. Bare `message://` URLs are wrapped in OSC 8 because terminals such as Ghostty don't detect that scheme in plain text. A link that wraps is closed and reopened on each row. Over-width tables that get reflowed lose their links, because reflow works from ANSI-stripped cells. State-detection captures don't use `-e`. See `src/hyperlinks.ts`.

**Message prefixes in captured panes.** Every capture pane (a local agent, the system coordinator, a per-repo coordinator, and a peer's agent or coordinator) colors the `[sent by <sender>]:` prefix that `ib send` delivery puts on each message (§4.1 step 4, §16.4), so scrolling back shows where each message arrived and who sent it. The prefix is bold and colored by sender, in the team chat box's colors: the person (`user`, `user <name>`) bright blue, an agent (`agent <id>`, or any bare `<id> in @<team>`) cyan, and any other sender (`watchdog`, `@system`, `@telegram`, or an `@` sentinel in a team send) bright magenta. The label ends at the first `]:`, so a `user.name` holding brackets still matches. Only a prefix where a CLI draws the start of a message is colored: at column 0 after the prompt marker of a user turn (Claude `❯`, Codex `›`, agy `>`), after the two-space indent where a turn that joins several queued messages starts the next one, or at column 0 with no marker. The same words behind an output marker (`⏺`, `•`, a diff's `+`) or indented further (quotes, code, diffs) stay plain; a reply paragraph that itself starts with the prefix sits at the same two-space indent and is colored too. Coloring happens in the display wrap (`CaptureView`, `src/tui/sender-highlight.ts`) on the text the pane draws: the transcript above the input box when the pane slices the box off, or the whole capture, the CLI's own input box included, when it shows the CLI's own input box (a local pane while its own input field is hidden). The capture itself is not changed, so chrome and state detection read it as before. A style that word-wraps is reset at the end of each row and set again on the next, so a wrapped prefix stays colored and no color spills into the column to the right of the pane.

| Input | What it controls now |
|-------|----------------------|
| `splitPaneLeftWidth` (in `layout.json`) | The DISPLAY split position (middle vs. right pane) and the width the center pane reflows to. Divider drag (`[`/`]` with active-agent/right-pane focus) changes it; it is NOT written to any tmux window. |
| `sidebarWidth` → `mainWidth` | Sidebar width and the width the coordinator panes reflow to. No tmux window follows it. |
| `PINNED_TMUX_WIDTH` | The fixed width of every agent + coordinator tmux window. |

**No tmux width feedback.** The tmux poller no longer has an `onWidth` callback (and therefore no longer queries `window_width` on every agent switch). A tmux-reported width can never mutate `splitPaneLeftWidth` or `layout.json`. The old `layoutRestored` / `skipWidthReports` race plumbing is gone with it.

**Spawn / resume / coordinator width.** `ib new-agent` (spawn), `ib resume`, and coordinator creation all size their tmux session via `getTmuxWidthForAgent()` → `tmuxWidthForAgent()`, which now returns `PINNED_TMUX_WIDTH` for both agents and coordinators. So sessions start pinned even when launched outside the TUI.

**One-time re-pin migration.** On the first populated `onUpdate` after `ib watch` boots (`pendingTmuxResize`, armed unconditionally via `requestTmuxRepin()`), every existing agent (from `flatList`), every per-repo coordinator (from `watcher.lastAgents`), and the system `ib-coordinator` session is resized once to `PINNED_TMUX_WIDTH`. This brings sessions that were spawned by a pre-pin binary up to the pin. New spawns already start pinned.

**External clients (Ghostty).** `openInGhostty` attaches with `tmux set-option window-size latest` (`src/ghostty.ts`), so tmux re-fits the window to Ghostty's terminal dimensions while attached. On the attached→detached transition the window must be re-pinned or it would stay at the client's (typically narrower) width and the dashboard would reflow a too-narrow capture. For a regular agent, `checkClientAttached` resizes the window back to `PINNED_TMUX_WIDTH`. It checks when the agent is selected and then every 3 s while a client is attached; while attached, the agent's pane shows `[opened in terminal]` (its id and session, centered) instead of its capture. After `C` opens the agent's session in Ghostty, it checks every 3 s while the row stays selected, attached or not, so the panel appears once Ghostty's client attaches, without selecting the row again. Coordinators (the system `ib-coordinator` and the per-repo coordinator) can also be opened in Ghostty (`handleOpenGhosttyTmux`), and the agent path does not cover them, so `checkCoordinatorClients` (driven by a 3s timer that runs while a coordinator pane is displayed, started/stopped from `updatePollerVisibility`) applies the same detach re-pin to whichever coordinator session is visible. After `C` on the system coordinator, its session is checked while its row stays selected even outside its TMUX view, so a detach seen there re-pins it too; the per-repo coordinator's `C` works from its repo header in REPO mode, where its pane, and so its check, already shows. Coordinator panes show no `[opened in terminal]` panel.

**Input-box chrome is detected on UNWRAPPED logical lines.** Because a pinned-width separator is a single ~1000-col logical line, the center/coordinator pane detects and slices the CLI's input-box chrome on the *logical* lines (`computeChromeSlice` in `src/tui/wrap.ts`) BEFORE word-wrapping the transcript to the pane width. Detecting after wrapping would explode one separator into ~13 full-width separator rows and mis-slice. Status lines (chrome below the input separator) are truncated to width, never wrapped. See §11 / `docs/implementation-notes.md`.

---

## 14. Repo Configuration Health Check

### 14.1 Purpose

itsybitsy manages complex configuration across multiple locations: global hooks in `~/.claude/settings.json`, per-repo base settings in `<repo>/.claude/settings.local.json`, per-agent settings in agent worktrees, and `meta.json` files for each agent. Configuration can become inconsistent through crashes, partial cleanup, or bugs in the retire/merge/nuke lifecycle. The health check detects these inconsistencies and surfaces them in the TUI so the user can fix them before they cause hard-to-diagnose failures.

**Motivating example**: An agent's `hook-check-path` hook was left in a repo's `.claude/settings.local.json` after the agent was retired. This caused the hook to fire in the user's direct Claude session, blocking all tool calls because the agent ID referenced a non-existent agent. The health check catches this class of issue proactively.

### 14.2 When Health Checks Run

Health checks run automatically at two points:

1. **Dashboard startup**: When `ib watch` launches, all registered repos are checked before the first render.
2. **Add-repo**: When a repo is added (via `ib add`, or the `A` keybinding folder browser's `[ Add ]` or `[ New Repo ]` button), the new repo is checked immediately. `[ New Repo ]` is enabled only on a folder that is not a git repo: it asks for a folder name, creates that folder inside the selected one, runs `git init` and an empty "Initial commit" in it, and adds it to the registry.
3. **On-demand**: The user can manually re-run health checks via a keybinding in the TUI (see §14.6).

Health checks are non-blocking — the dashboard renders immediately and health check results are populated asynchronously. A repo shows no warning indicator until its check completes.

### 14.3 Health Check Categories

Each check produces zero or more **warnings**. Warnings have a severity level and a human-readable message.

| Severity | Display | Meaning |
|----------|---------|---------|
| `error` | `🔴` | Broken configuration that will cause agent failures or block the user |
| `warning` | `⚠️` | Suspicious state that may indicate a problem |
| `info` | `ℹ️` | Non-critical observation |

#### 14.3.1 Leaked Agent Hooks in Repo Settings (error)

**What**: The repo's `.claude/settings.local.json` contains hooks that reference a specific agent ID (e.g., `ib hook-check-path agent-a1b2c3d4` or `ib hook-status agent-a1b2c3d4`).

**Why it's a problem**: Agent-specific hooks should only exist inside an agent's worktree at `<agent-dir>/repo/.claude/settings.local.json`. If they appear in the repo root's settings, they fire for the user's direct Claude session, where the referenced agent may not exist — causing hook failures that block tool calls.

**Detection**: Parse `<repo>/.claude/settings.local.json`. Scan all hook commands (across all hook types: `PreToolUse`, `Stop`, `PermissionRequest`, `SessionStart`, `UserPromptSubmit`) for patterns matching `ib hook-check-path <id>`, `ib hook-status <id>`, `ib hook-permission-denied <id>`, or `ib hook-mark-running <id>` where `<id>` matches the agent ID format (`agent-[0-9a-f]+` or any string matching `isValidAgentId()`). The `ib hooks intercept-task` and `ib hooks session-start` commands (without agent IDs) are legitimate global/repo hooks and should NOT be flagged.

**Message**: `"Leaked agent hook in .claude/settings.local.json: <command> — this will block tool calls in your Claude session. Remove the hook entry or restore settings from version control."`

#### 14.3.2 Missing Global Hooks (warning)

**What**: The global `~/.claude/settings.json` is missing expected itsybitsy hooks (safety hooks or intercept-task hook).

**Why it's a problem**: Without global safety hooks, agents can access each other's worktrees or the main repo, and task interception won't redirect Task/Agent tool calls to `ib new-agent`.

**Detection**: Read `~/.claude/settings.json` and check for the presence of:
- **Safety hooks** (checked as a group): `ib hooks main-path` (PreToolUse), `ib hooks session-start` (SessionStart), and at least one `ib hooks inject-status` hook (UserPromptSubmit or PostToolUse). If ANY of these are missing, warn.
- **Intercept-task hook**: `ib hooks intercept-task` in PreToolUse (installed with the `Task|Agent|TaskCreate|ListAgents|Bash|AskUserQuestion` matcher). Detection matches on the command only, not the matcher string, so older Bash-less installs still register as installed. Checked separately since it's an optional but recommended hook.

**Message**: `"Missing global safety hooks in ~/.claude/settings.json — run setup (h) to install"` or `"Missing intercept-task hook in ~/.claude/settings.json — run setup (h) to install"`

#### 14.3.3 Orphaned Agent Directories (warning)

**What**: An agent directory exists in `.itsybitsy/agents/<id>/` but has no corresponding tmux session AND no valid `meta.json`, or has a `meta.json` that references a tmux session that doesn't exist and the agent is older than 30 seconds (past the creating grace period).

**Why it's a problem**: Orphaned directories consume the `maxAgents` count and clutter the agent tree. They may indicate a failed retire/nuke that left artifacts behind.

**Detection**: For each agent directory in `.itsybitsy/agents/`:
1. Check if `meta.json` exists and is valid JSON with required fields (`id`, `tmux_session`)
2. If `meta.json` is missing or malformed → orphaned (error severity)
3. If `meta.json` is valid but the tmux session doesn't exist and `created_epoch` is older than 30s → check if the agent has a worktree (`<agent-dir>/repo` exists). If no worktree, it's a stale directory (warning). If the worktree exists, it's a stopped agent — not flagged (normal state).

**Message**: `"Orphaned agent directory: <id> — no valid meta.json"` or `"Agent <id> has no tmux session and no worktree — stale directory"`

#### 14.3.4 Malformed meta.json (error)

**What**: An agent's `meta.json` exists but contains invalid JSON or is missing required fields.

**Why it's a problem**: Most itsybitsy operations depend on reading `meta.json`. A malformed file will cause crashes or silent failures in the watcher, hooks, and commands.

**Detection**: For each agent directory, attempt to parse `meta.json` and validate:
- Valid JSON
- Has `id` (string)
- Has `tmux_session` (string)
- Has `created_epoch` (number)
- `id` matches the directory name

**Message**: `"Malformed meta.json for agent <id>: <specific issue>"`

#### 14.3.5 Orphaned Git Worktrees (warning)

**What**: Git worktrees exist for agent branches (`agent/<id>`) that no longer have a corresponding agent directory in `.itsybitsy/agents/`.

**Why it's a problem**: Orphaned worktrees consume disk space and may cause branch conflicts when creating new agents.

**Detection**: Run `git worktree list --porcelain` in the repo root. For each worktree whose branch matches `agent/<id>`, check if `.itsybitsy/agents/<id>/` exists. If the directory is gone, the worktree is orphaned.

**Message**: `"Orphaned git worktree for agent/<id> — no agent directory exists. Clean up with: git worktree remove <path>"`

#### 14.3.6 Orphaned Git Branches (info)

**What**: Local git branches matching `agent/<id>` exist but have no corresponding agent directory or worktree.

**Why it's a problem**: Low severity — branches are cheap, but many orphaned branches clutter `git branch` output and may indicate incomplete cleanup.

**Detection**: Run `git branch --list 'agent/*'` in the repo root. For each branch `agent/<id>`, check if `.itsybitsy/agents/<id>/` exists OR if a worktree is checked out on that branch. If neither, the branch is orphaned.

**Message**: `"Orphaned git branch: agent/<id> — no agent or worktree exists"`

#### 14.3.7 Stale Agent References in meta.json (warning)

**What**: An agent's `meta.json` has a `manager` field pointing to an agent ID that no longer exists (directory removed, not just stopped).

**Why it's a problem**: The stop hook and watchdog attempt to notify the manager agent. If the manager doesn't exist, notifications silently fail. More importantly, the agent tree will show broken parent-child relationships.

**Detection**: For each agent, if `meta.json.manager` is set, check if `.itsybitsy/agents/<manager-id>/` exists.

**Message**: `"Agent <id> references non-existent manager <manager-id>"`

#### 14.3.8 Agent Hook Referencing Wrong Agent (warning)

**What**: An agent's worktree `settings.local.json` contains hooks that reference a different agent's ID.

**Why it's a problem**: Hooks like `hook-check-path` and `hook-status` use the agent ID to locate the correct `meta.json` and enforce path isolation. If the ID is wrong, the hook will either fail (agent not found) or enforce the wrong agent's boundaries.

**Detection**: For each active agent, read `<agent-dir>/repo/.claude/settings.local.json` and extract agent IDs from hook commands. Verify each ID matches the agent's own ID from its directory name.

**Message**: `"Agent <id> has hooks referencing wrong agent <other-id> in settings.local.json"`

### 14.4 Warning Data Structure

```typescript
interface RepoHealthWarning {
  repoPath: string;
  severity: "error" | "warning" | "info";
  category: string;       // e.g., "leaked-hooks", "missing-global-hooks", "orphaned-dir"
  message: string;        // Human-readable description
  agentId?: string;       // If the warning is about a specific agent
  fix?: string;           // Optional suggested fix command
}

interface RepoHealthReport {
  repoPath: string;
  checkedAt: number;      // epoch ms
  warnings: RepoHealthWarning[];
}
```

### 14.5 TUI Display

#### 14.5.1 Repo Header Warning Indicator

When a repo has health warnings, the repo header in the agent tree shows a warning indicator:

```
▾ my-app 🔴          ← has error-severity warnings
▾ other-repo ⚠️       ← has warning-severity warnings (no errors)
▸ clean-repo          ← no warnings (no indicator)
```

The indicator shows the highest severity across all warnings for that repo: `🔴` if any errors exist, `⚠️` if only warnings/info, nothing if clean.

#### 14.5.2 REPO Pane Mode Details

When a repo header is selected and the pane mode is REPO, the health warnings are displayed below the existing repo info content:

```
─── Health ───
🔴 Leaked agent hook in .claude/settings.local.json: ib hook-check-path agent-a1b2c3d4
   Fix: Remove the hook entry from .claude/settings.local.json
⚠️ Missing global safety hooks — run setup (h) to install
⚠️ Orphaned git worktree for agent/agent-deadbeef
   Fix: git worktree remove .itsybitsy/agents/agent-deadbeef/repo
ℹ️ Orphaned git branch: agent/agent-cafebabe
```

If no warnings exist, the health section shows: `✅ No configuration issues detected`

#### 14.5.3 Info Panel Summary

When a repo header is selected, the info panel (§11.4) includes a one-line health summary after the agent count:

```
Path: /Users/me/projects/my-app
Agents: 3 (running: 2, waiting: 1)
Health: 🔴 1 error, ⚠️ 2 warnings
```

Or: `Health: ✅ OK`

### 14.6 Manual Re-check

The `H` keybinding (Shift+h, distinct from `h` for setup dialog) triggers a re-run of health checks for all repos. A timed message "Re-checking repo health..." is shown in the status bar. Results replace any previous warnings.

### 14.7 Implementation Notes

- Health checks should complete in <100ms per repo for typical repos (a few agents, standard git setup). Git operations (`worktree list`, `branch --list`) are the most expensive and should be batched.
- The global hooks check (`~/.claude/settings.json`) runs once at startup, not per-repo.
- Results are cached in memory as a `Map<repoPath, RepoHealthReport>`. The cache is invalidated on manual re-check or when the watcher detects changes in `.itsybitsy/agents/`.
- Health checks must not modify any files — they are strictly read-only and diagnostic.
- The `readAllAgents()` pipeline already reads `meta.json` for every agent — health checks for §14.3.3, §14.3.4, and §14.3.7 can piggyback on this data rather than re-reading.

### 14.8 Auto-Resolve

Some health check categories can be automatically resolved. The `f` keybinding (active only in REPO mode when resolvable warnings exist) triggers auto-resolution after a confirmation dialog.

#### 14.8.1 Resolvable Categories

| Category | Action |
|----------|--------|
| `leaked-hooks` (§14.3.1) | Remove the matching hook entries from `.claude/settings.local.json` |
| `orphaned-dir` (§14.3.3, all variants) | Remove the agent directory (`rm -rf`) — both the "stale directory" variant (warning severity, valid meta but no tmux/worktree) and the "no valid meta.json" variant (error severity). Directories inside `.itsybitsy/agents/` with no valid meta.json are clearly abandoned and safe to remove; agent IDs are validated to prevent path traversal. |
| `orphaned-worktree` (§14.3.5) | Run `git worktree remove <path> --force` |
| `orphaned-branch` (§14.3.6) | Run `git branch -D <branch>` |
| `stale-manager-ref` (§14.3.7) | Remove the `manager` field from the agent's `meta.json` |

#### 14.8.2 Non-Resolvable Categories

| Category | Reason |
|----------|--------|
| `missing-global-hooks` (§14.3.2) | Requires running setup (`h` key) — too complex for a single auto-fix |
| `malformed-meta` (§14.3.4) | Risk of data loss — malformed files need manual inspection |
| `wrong-agent-hooks` (§14.3.8) | Modifying a potentially running agent's settings is risky |

#### 14.8.3 User Interaction

1. **Keybinding**: `f` — only active when in REPO mode with at least one resolvable warning. Shown in the REPO pane hint line and status bar when applicable.
2. **Confirmation dialog**: Lists each resolution action (one line per warning with severity icon). Defaults to Cancel.
3. **Post-resolve**: After resolution completes, a timed notice shows the result count (e.g., "Fixed 3 issue(s)"). Health checks are automatically re-run to update the display.

---

## 15. Remote Control Integration

### 15.1 Overview

Claude Code's [Remote Control](https://code.claude.com/docs/en/remote-control) feature allows a local Claude Code session to be controlled from claude.ai/code or the Claude mobile app (iOS/Android). The local session makes outbound HTTPS requests to the Anthropic API — no inbound ports are opened. Remote clients connect through the Anthropic API, which routes messages between the web/mobile interface and the local session. All traffic uses TLS.

Remote Control is relevant to itsybitsy because it enables users to interact with coordinator sessions from a phone, tablet, or any browser — sending messages, reviewing agent output, and orchestrating work without being at the terminal running `ib watch`.

### 15.2 How Remote Control Works

Key characteristics:

- **Outbound-only networking**: The local Claude process polls the Anthropic API. No firewall changes or port forwarding needed.
- **Two modes**: Server mode (`claude remote-control`) runs headlessly waiting for remote connections. Interactive mode enables remote access alongside local terminal interaction.
- **Turning interactive mode on and off**: the `--remote-control [name]` launch flag explicitly enables it, with `name` as the session name. Without the flag, whether it auto-starts depends on a server-side gate, so it is not deterministic, and `remoteControlAtStartup: true` in project or local settings is ignored. The `disableRemoteControl: true` settings key reliably turns it off. itsybitsy uses the flag to turn it on and the settings key to keep it off (§15.3.2).
- **Session persistence**: If the laptop sleeps or network drops, the session reconnects automatically when the machine comes back online. Extended outages (>10 minutes) cause the session to time out and exit.
- **Authentication**: Requires claude.ai login (`/login`). API keys are not supported for Remote Control.
- **Plan requirements**: Available on Pro, Max, Team, and Enterprise plans. Team/Enterprise admins must enable Claude Code in admin settings.
- **Version requirement**: Claude Code v2.1.51 or later.
- **Server mode features**: `--name` for session title, `--spawn <mode>` for concurrent sessions (`same-dir` or `worktree`), `--capacity <N>` for max concurrent sessions (default 32), `--verbose` for detailed logs, `--sandbox`/`--no-sandbox` for filesystem isolation.
- **Security**: Uses multiple short-lived credentials, each scoped to a single purpose and expiring independently. Same transport security as any Claude Code session.

### 15.3 Integration Design

#### 15.3.1 Scope: System Coordinator Only

Remote Control can be enabled **only for the system coordinator** — not for per-repo coordinators or regular agents. Every other Claude `settings.local.json` itsybitsy writes carries `disableRemoteControl: true`: worktree and `--no-worktree` agents (`buildAgentSettings()` in `src/ib-commands.ts`, which applies the key after the project's `settings.json` so a project cannot turn it back on) and per-repo coordinators (the `coordinatorMode` branch of `newAgent()` and the `repo-coordinator` branch of `ensureIsolatedClaudeSettings()`). Codex and agy agents do not use Claude settings files. Rationale:

1. **The system coordinator is the user-facing orchestration layer.** It is the single entry point for directing work across all repos. Remote control of this one session gives the user full control over the entire itsybitsy fleet.
2. **Per-repo coordinators are internal infrastructure.** They receive direction from the system coordinator, not the user directly. Exposing them via Remote Control would create a confusing multi-session experience on the mobile app (one session per registered repo).
3. **Regular agents should never be user-controlled remotely.** They follow instructions from their manager/coordinator and have no user-facing interaction model.
4. **Resource efficiency.** Each Remote Control session maintains a persistent polling connection. One connection for the system coordinator is lightweight; one per agent would not scale.

The system coordinator already accepts user input via `tmux send-keys` (§12.3.3). Remote Control provides an additional, more ergonomic input path — the user types in the claude.ai/code interface, and the system coordinator receives it as if typed locally.

#### 15.3.2 Launch Mode

The system coordinator's Remote Control is set by the `remoteControl` frontmatter field of `~/.itsybitsy/agent-types/system-coordinator.md` (§15.4). `ensureSystemCoordinator()` loads that layer at launch, before it writes the settings file, and acts on the value in two places:

| `remoteControl` | `~/.itsybitsy/.claude/settings.local.json` | Launch line |
|-----------------|--------------------------------------------|-------------|
| `true` | `disableRemoteControl` omitted | `--remote-control <name>` added (name from §15.3.4) |
| `false`, absent, or the layer fails to load | `disableRemoteControl: true` | no flag |

Both parts are needed when it is on. The flag is what turns Remote Control on, because auto-start without it depends on a server-side gate. Omitting `disableRemoteControl` keeps the settings key from blocking the flag.

The flag goes on **both** launch lines, so a resumed session keeps Remote Control:

```
claude --model <model> --remote-control 'itsybitsy coordinator' [--channels ...]
claude --resume <id> --model <model> --remote-control 'itsybitsy coordinator' [--channels ...]
```

It comes before any imessage `--channels` value. The session name comes from `coordinator.remoteControlName`, falling back to `COORDINATOR_REMOTE_CONTROL_NAME` in `src/coordinator.ts` when empty. The examples above show that fallback. The name is single-quoted with `shellQuote()` because the line is typed into the coordinator's bash pane. Prompt delivery is unaffected: the SessionStart hook delivers the prompt (§12.1.5), and the session is reachable locally (via tmux) and, when on, remotely (via claude.ai/code).

Server mode (`claude remote-control`) is not used. It waits for remote connections before accepting input, so prompt delivery would have to change from the SessionStart hook and `tmux send-keys` to a `CLAUDE.md` file.

#### 15.3.3 Authentication Requirement

Remote Control requires claude.ai authentication (`/login`), not API keys. This means:

- Users must have run `claude` and completed `/login` at least once before enabling remote control.
- The health check (§14) should verify login status when remote control is enabled — add a new check category (§15.7).
- If the user's Claude Code installation uses an API key instead of claude.ai auth, remote control cannot be enabled. Nothing checks this before launch; the failure is visible in the coordinator's tmux output (§15.7).

#### 15.3.4 Session Naming

The session is named by the `--remote-control` flag's argument. Set `coordinator.remoteControlName` with `ib config set coordinator.remoteControlName "My coordinator"` or in the setup dialog’s Config tab. This string config key defaults to empty; an empty or missing value uses `itsybitsy coordinator`. It appears under that name in the claude.ai/code session list and the Claude mobile app. Changes apply on the next system coordinator launch, including resume-based restarts. Setting the name does not enable Remote Control; the `remoteControl:` frontmatter field still controls that.

### 15.4 Configuration

Frontmatter field in `~/.itsybitsy/agent-types/system-coordinator.md` (§2.2):

```markdown
---
name: system-coordinator
spawnable: false
remoteControl: false
---
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `remoteControl` | boolean | `false` | Enable Remote Control for the system coordinator. `true` omits `disableRemoteControl` from the coordinator's `settings.local.json` and adds `--remote-control <name>` to its fresh and resume launch lines (name from §15.3.4). `false` or absent writes `disableRemoteControl: true` and passes no flag. Requires claude.ai authentication. |

Rules for the field:

- **Only in `system-coordinator.md`.** `validateAllAgentTypes()` rejects it in any other agent-type file, even as `false`, and `ib watch` refuses to start (§2.8). A non-boolean value in `system-coordinator.md` is also rejected.
- **Never inherited.** Like `spawnable`, it is read from `system-coordinator.md`'s own frontmatter. `_all.md` and any `inherits:` parent cannot supply it.
- **Fails closed.** If `system-coordinator.md` fails to load (for example a broken `inherits:` chain), the error is logged to `watch.log` and Remote Control stays off. Only a literal `true` turns it on.
- **Not a `config.json` key.** There is no `coordinator.remoteControl` config key. A leftover one in `~/.itsybitsy/config.json` is ignored.

**Default off**: The embedded `system-coordinator.md` ships with `remoteControl: false`. The TUI coordinator experience is sufficient for most users. Remote Control is opt-in for users who want mobile/browser access to the coordinator.

### 15.5 TUI Integration

#### 15.5.1 Changing the Setting

The session name (`coordinator.remoteControlName`) is editable in the setup dialog’s Config tab (§15.3.4). There is no enablement toggle in the setup dialog or the settings list. To enable or disable Remote Control, edit `remoteControl:` in `~/.itsybitsy/agent-types/system-coordinator.md`, then restart the system coordinator, for example with `R` (a resume-based restart) or `/restart` in the coordinator chat box (a fresh restart; §4, §12.1). The value is read only at launch: it decides the `settings.local.json` contents and the launch line, so a running session keeps the mode it started with, and the header indicator is yellow until a restart (§15.5.2). Either restart applies the new value, because the fresh and the resume launch lines both carry the flag when it is on.

#### 15.5.2 Status Indicator

The `ib watch` top header shows a `● Remote Control` indicator between `● Collector` and `● Telegram`, with the same spacing and colors. It compares two inputs:

- **Configured**: `system-coordinator.md` has `remoteControl: true` now. It is resolved with `loadAgentType()`, as the launch resolves it, so a layer that fails to load counts as not configured.
- **Launched**: the system coordinator is not stopped, and its `~/.itsybitsy/.claude/settings.local.json` exists, parses to a JSON object, and does not contain `disableRemoteControl: true`. A missing or unreadable file counts as not launched. `ensureSystemCoordinator()` writes this file at every launch and does not rewrite it while the tmux session exists (§15.3.2), so it records how the last launch was configured. A stop (`x`, or the tmux session killed outside itsybitsy) leaves the file in place, so the coordinator's state is checked separately.

"Stopped" is the system coordinator's state in the agent tree (no tmux session, §12.1.6), taken from the dashboard's watcher updates, not from a new probe. It counts only after two watcher updates in a row report `stopped`; a missing state or any other state resets the count. A launch leaves no tmux session for well under a second (a restart kills the old one first; a first launch has not created it yet), and watcher passes run on a 2-second tick, so two stopped updates in a row mean the coordinator really is stopped. A stale stopped pass that finishes after a launch is followed by a running pass, which resets the count. This holds for a launch from any process, `ib respawn @system` included.

| Configured | Launched | Indicator | `?` help row (Status section, after Collector) |
|------------|----------|-----------|------------------------------------------------|
| no | no | hidden | none |
| yes | yes | green | `on` |
| yes | no (coordinator stopped) | yellow | `on in system-coordinator.md; coordinator stopped: start it (R)` |
| yes | no (launched without it) | yellow | `turned on in system-coordinator.md; restart the coordinator (R) to apply` |
| no | yes | yellow | `turned off in system-coordinator.md; still on until the coordinator restarts (R)` |

Yellow means the coordinator must be started or restarted to match `system-coordinator.md` (§15.5.1); `R` on the system coordinator does both. The help text is wrapped onto two rows to fit the help panel.

Both files are read in process, never by spawning a process: when `ib watch` starts, again as soon as its startup launch of the coordinator ends (that launch may rewrite the settings file after the first read), and on every 5-second tick of the timer that also refreshes the Collector light. Each read takes both files fresh, so the first tick after a coordinator restart (`R`, `/restart`) shows the settings file that relaunch wrote. Every watcher update re-applies the coordinator's state to the last read, so a stop shows within two watcher updates. The header re-renders only when the light changes.

The indicator does not show the live connection to claude.ai (connected or reconnecting), because Claude Code does not expose it outside the session. The sidebar's coordinator panel and the system coordinator's agent tree row have no Remote Control indicator.

#### 15.5.3 Session Access Information

The session URL and QR code are displayed in the coordinator's tmux output (visible in the coordinator sidebar panel). itsybitsy does not need to parse or extract them — the user can read them directly from the tmux output or find the session in their claude.ai/code session list under its configured name (§15.3.4; default `itsybitsy coordinator`).

### 15.6 CLI Integration

No new `ib` commands are needed. Remote Control is managed through:

1. **Agent-type file**: `remoteControl:` in `~/.itsybitsy/agent-types/system-coordinator.md` (§15.4)
2. **System coordinator lifecycle**: `ensureSystemCoordinator()` loads that layer at every launch, passes the value to `writeCoordinatorFiles()` for the `disableRemoteControl` settings key, and adds the `--remote-control` flag to the launch line when it is `true` (§15.3.2)
3. **Session name**: set `coordinator.remoteControlName` through `ib config set` or the setup dialog’s Config tab, then restart the system coordinator (§15.3.4)

The existing `ib` command pattern (`ib hooks install/uninstall`) is not appropriate here because Remote Control is not a hook — it is a launch flag plus a settings key, both decided when the system coordinator starts. Change the relevant setting, then restart.

### 15.7 Health Check Integration

A new health check category is added to §14.3:

#### 15.7.1 Remote Control Version Check (warning)

**Not yet implemented.** The design:

**What**: Remote Control is enabled in `system-coordinator.md` but the Claude Code version is too old.

**Detection**: When `system-coordinator.md` sets `remoteControl: true`, check Claude Code version is >= 2.1.51 (parse output of `claude --version`).

**Message**: `"Remote Control enabled but Claude Code version is <version> (requires >= 2.1.51)"`

**Authentication**: There is no reliable programmatic way to detect whether the user has completed `/login` vs using an API key — `ANTHROPIC_API_KEY` may coexist with a valid login. If Remote Control fails at runtime due to missing auth, the error is visible in the coordinator's tmux output.

### 15.8 Security Considerations

#### 15.8.1 Permission Model

Remote Control does not change the system coordinator's permissions. The coordinator still has only `Bash(ib:*)` — it can run `ib` commands and nothing else. A remote user has exactly the same capabilities as someone typing in the TUI's coordinator input field:

- List agents (`ib list`)
- Send messages to agents (`ib send`)
- Merge/retire/create agents
- Check status and diffs

The deny list (Read, Write, Edit, etc.) is enforced by Claude Code's `settings.local.json` regardless of whether input comes from tmux, the TUI, or a remote client. Remote Control is just another input surface — it does not bypass permission enforcement.

#### 15.8.2 Authentication Boundary

Remote Control sessions are tied to the user's claude.ai account. Only someone authenticated with that account can connect to the session. There is no shared-access or team-access model.

**Shared-account risk**: If someone else has access to the same claude.ai account (shared credentials, compromised account, or team admin on a Team/Enterprise plan), they can connect to the Remote Control session and issue `ib` commands — creating agents, merging code, killing work. The trust boundary is the claude.ai account, not the local machine. Mitigation: use a dedicated claude.ai account for itsybitsy in shared environments, and follow standard account security practices (strong password, MFA).

#### 15.8.3 Network Exposure

The system coordinator makes outbound HTTPS connections only. No inbound ports are opened on the user's machine. The Anthropic API acts as a relay — the remote client and local session never communicate directly. This means:

- No firewall configuration is needed
- The machine is not exposed to incoming connections
- Network security posture is unchanged from a standard Claude Code session

#### 15.8.4 Session Lifetime

The Remote Control session lives as long as the system coordinator's tmux session. When `ib watch` exits and the last reference is released (§12.1.2), the coordinator is killed and the Remote Control session ends. The session also times out after ~10 minutes of network unavailability.

**Risk**: If a user enables Remote Control, starts a task from their phone, then closes their laptop, the coordinator continues running (tmux persists across terminal closures). The task completes and agents may be waiting for review. When the user reopens their laptop, the session reconnects and they can continue. This is the intended behavior — Remote Control is designed to survive interruptions.

#### 15.8.5 Risks and Mitigations

| Risk | Severity | Mitigation |
|------|----------|------------|
| Unauthorized remote access | Low | Tied to claude.ai account auth; same security as any Claude Code session |
| Shared-account access | Medium | Anyone with access to the same claude.ai account can connect and issue `ib` commands. Use a dedicated account in shared environments. See §15.8.2 |
| Coordinator permission bypass via remote input | None | Permissions enforced by `settings.local.json`, not input source |
| Persistent session after `ib watch` exit | Low | Session killed with coordinator tmux session; timeout after 10min network loss |
| Stale session in claude.ai session list | Low | Session shows offline status when coordinator is not running |
| Remote input during confirmation dialog | Low | If remote client sends input while coordinator is mid-interaction (e.g., confirmation prompt), it could confirm an unintended action. Same race condition exists with `tmux send-keys` today; Remote Control makes it more likely since remote user lacks visibility into exact UI state. Coordinator processes input sequentially — no additional mitigation needed beyond existing model |

### 15.9 Affected Files and Modules

| Module | Role |
|--------|------|
| `src/agent-types.ts` | `remoteControl` frontmatter field on `AgentType` (leaf-only, `true` only for a literal `true`). `validateAllAgentTypes()` rejects it outside `system-coordinator.md` and rejects a non-boolean value there. |
| `docs/agent-types/system-coordinator.md` | The embedded default declares `remoteControl: false`. |
| `src/coordinator.ts` | `ensureSystemCoordinator()` loads the `system-coordinator` layer before `writeCoordinatorFiles(remoteControl)`, which writes `disableRemoteControl: true` into `systemCoordinatorSettingsPath()` unless the value is `true`. The fresh and resume launch lines add `--remote-control` with the shell-quoted `coordinator.remoteControlName` config value (falling back to `COORDINATOR_REMOTE_CONTROL_NAME` when empty) when it is `true`. |
| `src/ib-commands.ts` | Writes `disableRemoteControl: true` into every other Claude `settings.local.json`: `buildAgentSettings()` (worktree and `--no-worktree` agents), the `coordinatorMode` branch of `newAgent()`, and the `repo-coordinator` branch of `ensureIsolatedClaudeSettings()`. |
| `src/remote-control-light.ts` | `readRemoteControlFiles()` reads the two files; `remoteControlStatus()` combines them with the coordinator's stopped state into the header light (§15.5.2). `remoteControlDetail()` gives its help-panel text. |
| `src/tui/dashboard.ts` | Draws the `● Remote Control` header indicator. `refreshRemoteControlStatus()` runs at startup, when the startup launch ends, and on every 5-second `statusLightTimer` tick. `onUpdate` passes the watcher's system coordinator state on (`isSystemCoordinatorStopped()`). `setRemoteControlStatus()` re-renders only when the light changes. |
| `src/tui/agent-actions.ts` | `handleHelp()` adds the Remote Control row to the help panel's Status section while the indicator is shown. |
| `src/health-check.ts` | Not yet implemented: remote control prerequisite check (version, §15.7). |

### 15.10 Limitations and Future Work

- **Per-repo coordinators**: Remote Control is not enabled for per-repo coordinators in this design. If users need direct remote access to a specific repo's coordinator, they can send commands through the system coordinator (e.g., `ib send itsybitsy "review the latest PR"`). A future enhancement could allow per-repo remote control sessions, but the UX of multiple remote sessions needs careful design.
- **Multi-user access**: Remote Control is single-user (tied to claude.ai account). Team scenarios where multiple users control the same itsybitsy instance are not supported. This would require a different architecture (e.g., a shared web UI).
- **Session recovery**: If the coordinator process crashes, the Remote Control session is lost. The user must restart via the TUI (`R` key); the resume launch line carries `--remote-control`, so the restarted session has Remote Control again. A future enhancement could restart the coordinator automatically.
- **Notification forwarding**: Remote Control does not provide push notifications. The user must actively check the session to see coordinator output. Integration with the Claude mobile app's notification system would be a valuable future enhancement.
- **`--spawn worktree` mode**: Not used because the system coordinator has no codebase. If per-repo coordinators gain Remote Control in the future, `--spawn worktree` could be relevant for isolating concurrent sessions.

---

## 16. Teams

A **team** is a named, cross-repo group of agents that share a "chat room": a message sent to the team fans out to every member except the sender. Teams let agents from potentially different repos coordinate without each sender having to know and enumerate every recipient's agent ID. The feature is layered entirely on top of the existing message-passing infrastructure (§4) — a team send is a named fan-out over `sendMessage`, so it inherits per-agent serialization (§4.1.1), cross-repo delivery, the `[sent by ...]` prefix machinery, and the `state: "running"` reset for free.

Teams are a **TypeScript-only** feature with no bash reference equivalent.

### 16.1 The `@`-Sentinel Namespace

itsybitsy already addresses non-agent routing destinations with an `@`-prefixed **sentinel** convention (§4.1, §8.5, the watchdog notify path): `@system` resolves to the system coordinator, and `@<repo-name>` resolves to that repo's per-repo coordinator. A sentinel is a *named destination that resolves to one-or-more real recipients* — which is exactly what a team is.

Teams therefore reuse the same **addressing** namespace: a team is addressed as `@<team-name>`, a deliberate generalization of the existing sentinel — from "resolves to 1 coordinator" to "resolves to N members" — not a new syntax. (This is a statement about the user-facing address space only. It does **not** mean teams drop into the existing resolver code for free — the resolver currently hard-errors on unknown `@name` and returns a single recipient; see §16.4 "Resolver integration is net-new code.")

**Why `@` and not `#`:** an earlier design used `#<team-name>`, but `#` begins a comment in POSIX shells, so a bare `ib team add #team agent-id` would have everything from `#team` onward swallowed by the shell. `@` has no shell-metacharacter problem in any position, so `ib send @team "msg"` and `ib team add @team agent-id` both work unquoted.

**Team-name validation (allowlist):** a team name must match a strict character allowlist before it is ever stored or interpolated into a delivery prefix or session-start injection. The allowed character set mirrors `isValidAgentId` / `isValidTmuxSession` in `validation.ts`: ASCII alphanumerics, hyphen, and underscore (`/^[A-Za-z0-9_-]+$/`), non-empty, with a reasonable length cap. This is **required**, not optional, for three reasons: (a) a name containing `/` would collide with the `@<repo>/<agent>` slash-addressing form (§12.3.1); (b) the name is echoed verbatim into the `[sent by … in @<team>]:` prefix typed into a tmux pane and into the session-start injection, so an unconstrained name is an injection vector; (c) the name is used as a JSON object key and in CLI arguments. `ib team create` rejects any name that fails the allowlist. Case is significant for storage but see the case-folding rule below.

**Flat namespace, collision-prevented at creation (the "Option B" rule):** because `@system`, `@<repo-name>`, `@coordinator`, and `@<team-name>` all share one flat `@` namespace, an ambiguous name would otherwise have to be resolved by guessing precedence at send time. Instead, ambiguity is **refused at creation**:

- `ib team create @<name>` fails if `<name>` is a **reserved word**. The reserved set is the **union of three distinct sources**, NOT a single constant — `BARE_RENDERED_SENTINELS` alone is insufficient (it currently contains only `@watchdog`, `ib-commands.ts`). The implementer must reserve, with the leading `@` stripped: (1) the system coordinator id — `SYSTEM_AGENT_ID` (which is `"@system"` in `hooks/shared.ts`; stripping the `@` yields the reserved word `system`); (2) the literal `coordinator` (already hard-refused as a repo name in `registry.ts`, so teams must mirror it); (3) every member of `BARE_RENDERED_SENTINELS` (`ib-commands.ts` — currently the single entry `@watchdog`, reserving `watchdog`). Derive each from its source constant at build time so the spec and code cannot drift; do not hard-code a literal list. (An earlier draft listed `telegram` here — **dropped**: no `@telegram` *send-target sentinel* exists in source; `channels.telegram` is a config key, not an address, so it is not a collision risk.)
- `ib team create @<name>` fails if `<name>` matches the basename **or the configured nickname** of any registered repo (§9, §12.3.1) — because `@<repo>` (by either name) already routes to that repo's coordinator. Both forms must be checked; checking only the basename leaves a nickname collision open. This mirrors `registry.ts`, which already checks both `repoDisplayName(r)` and `r.name` when refusing a colliding repo add/rename.
- **Case sensitivity — collision and storage are case-SENSITIVE**, to match the resolver. Confirmed against `resolveTarget` (`index.ts`): repo lookup uses strict `===` (`repoDisplayName(r) === repoName`), and the registry's own collision checks (`registry.ts`) are likewise `===` — there is no `toLowerCase` anywhere in the resolution or registry-collision path. Team names are therefore stored as entered and matched with `===` for both collision-prevention and resolution. A case-insensitive rule was considered and **rejected**: it would manufacture an asymmetry the rest of the system does not have (a `@Backend` address would not match a `backend` repo under `===` anyway, so there is nothing to shadow case-insensitively), and would silently introduce case-folding nowhere else in the codebase. If case-insensitive addressing is ever wanted, it must be a deliberate cross-cutting change specified in §12.3.1 — not smuggled in through the teams feature.

**Closing the namespace symmetrically (the repo-add side):** create-time prevention on the team side is not sufficient on its own — a repo added *after* a team of the same name would silently shadow the team, because the resolver checks repos before teams. Two acceptable resolutions, and the spec picks the first:

1. **Hard refusal (chosen):** adding a repo (§9) — or setting/changing a repo nickname via `renameRepo` (`registry.ts`, which already refuses nickname collisions against other repos' display-name and basename) — whose basename/nickname would collide with an existing team name is **refused**, exactly as the team-create side is refused. This keeps the flat namespace genuinely collision-free in both directions. The user must rename or delete the team first, or pick a non-colliding repo nickname.
2. *(Rejected)* A soft warning that lets the repo win and shadows the team — rejected because it reintroduces the silent-ambiguity the Option B rule exists to eliminate.

With bidirectional creation-time prevention, the resolver never has to guess. Resolution order for an `@`-target is documented as: `@system` (exact) → `@coordinator` / `@<repo>` (a registered repo's coordinator, by basename or nickname) → a team. Because both create paths refuse collisions, the first two branches can never overlap with the third — but the order is still specified so behavior is defined even if a stale `teams.json` survives a repo rename.

### 16.2 Team Registry State

Teams span repos, so team state cannot live in any one repo's `.itsybitsy/` directory. It lives at the user-wide tier alongside `repos.json` and `config.json` (§9, §7):

- **File**: `~/.itsybitsy/teams.json`

```json
{
  "teams": {
    "backend": {
      "created_epoch": 1780115734,
      "created_by": "@system",
      "members": ["agent-a1b2c3d4", "agent-e5f6a7b8"]
    }
  }
}
```

Fields:
- The map key is the bare team name (no `@` prefix; the `@` is the addressing sigil, not part of the stored name).
- `created_epoch`: unix epoch seconds at creation.
- `created_by`: the sentinel or agent ID that created the team (`@system`, an agent ID, or `""` for a human/CLI creation).
- `members`: array of agent IDs. Membership is **by agent ID** — see §16.5 for the lifecycle/ephemerality consequences. The ids are bare (no repo), and an id is unique only inside its repo, so a roster cannot tell apart two agents with the same id in different repos; §17.3 (**Which agent a roster id means**) says how readers resolve such an id.

Reads tolerate a missing file (no teams yet → empty map). Writes are atomic (tmp + rename), consistent with how `meta.json` and other user-tier state are written.

**Concurrency / locking (required).** Atomic rename guarantees no *torn* file, but **not** no *lost update*: a bare read-modify-write race (A reads `{m1}`, B reads `{m1}`, A writes `{m1,m2}`, B writes `{m1,m3}` → `m2` is lost) is real here, because `ib team add`/`remove`, lazy send-time pruning (§16.5), and teardown pruning all do read-modify-write on the single shared `teams.json`. Concurrent team mutations are plausible (e.g. the system coordinator adds a member while a worker's teardown prunes it). The outbox solves the analogous problem with `.outbox.lock` (§4.1.1); teams gets the same treatment:

- **Lock file**: `.teams.lock` beside `teams.json` in `~/.itsybitsy/`, an advisory lock acquired via exclusive create (`open(path, "wx")`, O_CREAT|O_EXCL) with backoff-retry and a stale-steal threshold, mirroring `acquireOutboxLock`/`steal` (§4.1.1). Every **unconditionally-mutating** operation (`create`, `add`, `remove`, `delete`, teardown-prune) performs **read → modify → write entirely under the lock**, released in a `finally`.
- **Three classes of access, not two** (resolving the apparent §16.2↔§16.5 contradiction):
  1. **Pure reads** include `ib team list`, watchdog roster snapshots, resolver lookups and the session-start scan. They read without a lock because the writer's atomic rename publishes a complete file.
  2. **Unconditional mutations** — `create`/`add`/`remove`/`delete`/teardown-prune: take the lock for the whole read-modify-write, as above.
  3. **Conditional mutations** include direct `ib roster` and `ib send @<team>` (§16.5). They read unlocked first. When they find a missing member, they acquire the lock, re-read the roster, recompute the removals and write the updated membership.
- The single global teams lock covers membership mutations. Message **delivery** uses the recipient's queue and serializes under that queue's own lock (§4.1.1).

### 16.3 Commands

All `ib team` subcommands and `ib roster` accept the team name **with or without** a leading `@` and normalize internally (strip a single leading `@`), so `@backend` and `backend` are equivalent on the command line. The team name is always a distinct positional argument, so the leading `@` is never required for disambiguation — accepting both forms simply means the user never has to remember which. (`ib send` is the one place the `@` carries meaning: `ib send @backend` routes to the team/sentinel namespace, whereas `ib send backend` looks up the exact agent ID or nickname per §12.3.1 — so for `ib send` the `@` is significant, not optional.) Team add and remove reject a selected agent if its bare roster ID would route to a different repo.

| Command | Behavior |
|---------|----------|
| `ib team create @<name>` | Create an empty team. Refuses reserved/colliding names per §16.1. Refuses a name that already exists. |
| `ib team add @<name> <agent-id>` | Add a member. Resolves `<agent-id>` via the same partial-match logic as `ib send` (§4.1). Fans out a join notice to the existing room (§16.4.1). No-op (not an error) if already a member. |
| `ib team remove @<name> <agent-id>` | Remove a member. Fans out a leave notice (§16.4.2). |
| `ib team list` | List all teams with member counts. |
| `ib team delete @<name>` | Tear down a team. Removes `teams.json` entry; does not notify (the team is gone). |
| `ib roster @<name>` | List every member with ID, repo, and current state (state read via `detectAgentStates()`). |
| `ib send @<name> "msg"` | Fan out to all members except the sender (§16.4). |

**Nonexistent-team handling:** every subcommand *except* `create` errors (`team @<name> not found`, non-zero exit) when `@<name>` is not an existing team — this applies to `add`, `remove`, `delete`, `roster`, and `send`. `create` errors instead when the name *already* exists (or fails the §16.1 collision/validation checks). `add` of an already-member agent is the one documented no-op-success (above).

A team **auto-prunes to empty but is not auto-deleted**: lifecycle pruning (§16.5) can leave a team with zero members, but the named team persists until `ib team delete`. The user named it; an empty roster is recoverable by `ib team add`, whereas an auto-delete would silently destroy intent.

### 16.4 Team Send (Fan-Out)

`ib send @<team> "message"` resolves the `@`-target to a team and then, for each member **other than the sender**, performs a standard `sendMessage` enqueue. Each enqueue uses the recipient's queue (§4.1.1). Delivery serializes per queue, including when legacy recipients share one.

**Resolver integration is net-new code, not free folding.** An earlier framing claimed teams "fold into" the existing `@`-sentinel resolver for free; that is **not accurate** and the implementer must not assume it. Today the send-target resolver (`resolveTarget`, `index.ts` ~365–401) (a) **hard-errors** on an unknown `@name` rather than falling through, and (b) returns a **single** destination, not an N-recipient set. Team support therefore requires two concrete changes:
1. A **team branch** added to the resolver, ordered per §16.1 (`@system` → `@coordinator`/`@<repo>` → team) — the team lookup must run only after the existing sentinel/repo branches fail, and must be reached *before* the unknown-`@name` hard-error.
2. A **return-shape that can express multiple recipients** (or a dedicated team-send path that bypasses the single-recipient resolver and calls `sendMessage` per member). The spec does not mandate which; it mandates that the single-recipient shape is acknowledged and handled, because silently reusing it would deliver to only one member.
3. The **call-site null-guard must be bypassed for team targets.** Today the `ib send` call site does `if (!resolvedAgent) process.exit(1)` (`index.ts`) — a single-recipient assumption. A team resolves to **zero-or-more** recipients, so a team target with an empty post-exclusion recipient set is a **success** (§ "Empty-team and self-only sends" below), not the `process.exit(1)` error that an unresolved single `@name` produces. The team-send path must branch *before* that guard: an unknown `@name` still exits non-zero ("not a team, repo, or agent"), but a *known* team with no eligible recipients returns success.

**Sender exclusion:** the sender (resolved at enqueue time via the CLI actor in §4.1) is omitted from the fan-out. An agent never receives an echo of its own team message. If the sender is not a member of the team (e.g. a human via CLI, or `@system`), all members receive it.

- Inside a registered agent worktree, every local send and team creation distinguishes a human terminal from the checkout’s agent. A plain send from a verified human is attributed to the user. A human can use their own tmux pane when ib verifies a terminal and a complete process chain through PID 1 without a Claude, Codex or agy ancestor. An unreadable process chain keeps the checkout’s agent attribution. The agent’s launch pane and the system coordinator session retain their managed identities. A human can use a sibling shell window in the agent’s tmux session. Remote terminal verification remains as described in §4.1.

**Membership scope — agents only (v1).** A team's `members` are **agent ids only**. `ib team add` resolves its argument through the same agent-id matcher as `ib send` (§4.1) and **rejects** a sentinel target — you cannot add `@system`, a per-repo coordinator (`@<repo>`/`@coordinator`), or another team to a team. Rationale: coordinators and `@system` already have their own addressing and lifecycle, and allowing a coordinator as a member raises undefined questions (does tearing down/restarting a coordinator fire a leave notice? does a coordinator get the imperative reply-rule injection?) that v1 deliberately sidesteps. Coordinators and `@system` may still **send** to a team (as non-member senders, all members receive it) — they just cannot be *members*. [^needs review] Coordinator-as-member is a plausible later extension; flagged as an explicit v1 scope boundary, not an oversight.

**Empty-team and self-only sends:** after sender-exclusion and dead-member pruning, the recipient set may be empty — either the team has zero members (auto-pruned, §16.3) or its only member is the sender. `ib send @<team>` in that case is a **no-op success** that prints an informational `no recipients in @<team>` line (not an error, not a silent nothing). This must be specified so the implementer does not pick a surprising behavior (error vs. silent).

**Dead/stopped members:** a member whose agent directory no longer exists is **pruned** from the roster at send time (skip-and-prune, see §16.5), not treated as an error. A member that exists but whose tmux session is stopped/complete is delivered to exactly as a point-to-point `ib send` would (the inline drain restarts/queues per §4.1.1) — team send does not special-case agent run state beyond what `sendMessage` already does.

**Delivery prefix:** the per-member message is formatted as:

```
[sent by <agent-id> in @<team-name>]: <message>
```

This extends the §4.1 step-4 prefix grammar. Note two intentional choices:

1. The literal word **"agent" is dropped** here, unlike the point-to-point agent format `[sent by agent <id>]:` (§4.1). In a team context the ` in @<team>` clause already establishes that the sender is an agent in a room, so "agent" is redundant. [^callout] This is a deliberate divergence from the point-to-point label and must not be "normalized" back to include "agent".
2. The `@<team-name>` token appears verbatim in the prefix so the recipient learns the reply target by example — to reply to the room, an agent echoes `ib send @<team-name> "..."`.

For a **human/CLI** sender (no `fromId`), the prefix follows the user form with the team clause: `[sent by user <name> in @<team-name>]: <message>` (or `[sent by user in @<team>]:` when no `user.name` is configured), consistent with §4.1 step 4.

**Implementation note:** the team identity is carried as an optional field on the queued message (`OutboxMessage.team?: string`) and resolved into the prefix at DRAIN time in `deliverMessage` — matching the §4.1.1 invariant that all label/prefix resolution happens at drain time, not enqueue time. Only the team name (a stable string) is captured at enqueue; no cwd-dependent resolution is deferred incorrectly.

> **Concrete trap (must not be missed):** `readOutbox` in `outbox.ts` reconstructs each `OutboxMessage` by **explicitly listing the known fields** when it parses a JSONL line (it does not spread the parsed object). A newly added `team` field will be **silently dropped on the round-trip through the queue file** unless `readOutbox`'s reconstruction (and the type guard it uses to validate a line) is updated to carry `team` through. This is the single most likely implementation bug for this feature — the field will appear to work for inline drains and vanish for watchdog-driven drains. The implementer must update both the `OutboxMessage` type and the `readOutbox` field reconstruction together, with a test that enqueues a team message and asserts it survives a read-back.

**Notice ordering (persist-then-notify).** All membership notices (join, leave) follow the same rule: the roster change is **persisted first** (under the `.teams.lock`, §16.2), and the recipient set is then **snapshotted once from the just-written roster** after the lock is released, and the notice fanned out to that snapshot. Concretely: for a join, the recipient set is the post-write members **minus the newly-joined agent** (who instead gets the new-member instruction, §16.4.1); for a leave, it is the post-write members (the departed agent is already absent from it). Using the post-write snapshot resolves the recipient-timing ambiguity — a member added/removed concurrently is reflected because the snapshot is taken after this operation's own committed write, and any *later* concurrent change carries its own notice. Notices are **best-effort** — a delivery failure does not roll back the membership change (consistent with the outbox being best-effort, §4.1.1). The fan-out happens **outside** the lock (it only reads the snapshot it already holds), so notice delivery never holds the global teams lock.

#### 16.4.1 Join Notice

When an agent is added to a team (`ib team add`), the **existing** members each receive a fan-out notice, and the **newly added** agent receives a notice that informs it of the reply protocol (since session-start, §16.6, only fires once and may have fired before the agent joined):

- To existing members: `[sent by <new-agent-id> in @<team>]: joined the team` (or an equivalent system-phrased line). [^needs review] Exact wording TBD in review.
- To the new member: a one-line instruction that it is now in `@<team>`, that it can see teammates with `ib roster @<team>`, and that it replies to the room with `ib send @<team> "..."`.

#### 16.4.2 Leave Notice

When a member leaves a team — whether via explicit `ib team remove`, single-agent teardown (`ib retire`/`ib merge`), or bulk teardown (any `ib nuke`) — the remaining members receive a leave notice. There are **two notice shapes**, chosen by *which command* drives the departure (§16.5), not by a runtime flag:

- **Per-agent leave notice** (`ib retire`, `ib merge`, `ib team remove`): `[sent by <agent-id> in @<team>]: left the team` (or system-phrased), with `fromAgent` stamped **explicitly** to the departed id (§16.5 sender-attribution rule — never cwd-auto-detected).
- **Coalesced leave notice** (any `ib nuke` — they all route through `nukeAgentList`): **one** notice per affected team summarizing all departures from that team, e.g. `3 members left @<team>` (and `1 member left @<team>` for a single-agent nuke), stamped as a **system send** (`@system` or the no-`fromAgent` user form), not any single departed id.

**Why two shapes — notice-storm avoidance.** A bulk operation (`nukeAllAgents`, `ib nuke <manager>` over many descendants) would otherwise produce an O(N²) storm: N departures from a shared team firing N notices, each to up to N−1 recipients. `nukeAgentList` prevents this by **accumulating** the pruned `(team, id)` pairs (returned up from `archiveAgent`, §16.5) across its whole loop and emitting **one** coalesced notice per affected team afterward, to that team's *surviving* members only. If a team has no survivors (all members torn down), no notice is sent (empty recipient set, §16.5 empty-survivor carve-out). The rule that **bulk teardown must not emit per-agent notices is not optional**; because every `ib nuke` flows through `nukeAgentList`, this is automatic — `nukeAgentList` is *always* the coalesced path, even for a single-agent nuke. [^needs review] The exact coalesced-summary wording is open.

### 16.5 Lifecycle and Membership Pruning

Membership is stored by agent ID, and agent IDs are **ephemeral** — they retire when an agent is merged, retired, or nuked (§1, §3). The roster must therefore be self-healing. The mechanism is two-tier: an **eager** prune at teardown (the primary path, fires the leave notice) and a **lazy** prune on read (a safety net for departures that skipped teardown).

**Eager prune — the membership *write* and the notice *fan-out* live at two different layers, and the fan-out belongs in the `ib-commands.ts` *command* functions, not in `agent-lifecycle.ts`.** This is the subtle part. `archiveAgent` *and* `teardownAgent` (`agent-lifecycle.ts`) are **repo-local**: `archiveAgent` is pure filesystem archival, and `teardownAgent(repoPath, …)` takes a single `repoPath` and has no `listRepos()` / `RepoEntry` access. The notice fan-out needs the **cross-repo `repos` list** (a team's surviving members may live in other repos), which is only reachable from the **`ib-commands.ts` command layer** (`retireAgent`, `mergeAgent`, `nukeAgentList`) — these can reach `listRepos()` (it is already imported in `ib-commands.ts`; these three functions don't call it *today* but trivially can). So:

- **Membership write → in `archiveAgent` (per agent, unconditional, no notice).** `archiveAgent` removes this agent's id from every team it belongs to, under the `.teams.lock` (§16.2), beside the existing `deleteAgentOutbox()` call. It emits **no** notice and needs no `repos` data — pruning by agent id only reads/writes `teams.json`. It **also reports the set of `(team, removed-agent-id)` pairs** it pruned: `archiveAgent` currently returns `string | null` (the archive folder path), so this is a **return-type widening** (e.g. to an object/tuple carrying both the existing archive path and the pruned pairs), **not** a replacement — existing callers that read the archive path must keep working. `teardownAgent` **threads the pruned pairs up** to its caller (its `boolean` return likewise widens to carry them).
- **Notice fan-out → in the `ib-commands.ts` command function that drove the teardown**, after `teardownAgent`/`archiveAgent` return the pruned pairs. Each command has `listRepos()` and knows whether it tore down one agent or many:
  - **`retireAgent`** (`ib retire`) — calls `teardownAgent` directly for exactly one agent → fans out **one per-agent leave notice** per affected team, `fromAgent: <departed-id>`.
  - **`mergeAgent`** (`ib merge`) — calls `archiveAgent` directly (it does **not** go through `teardownAgent`) for exactly one agent → fans out **one per-agent leave notice** per affected team, `fromAgent: <departed-id>`. (This path must be specified separately precisely because it bypasses `teardownAgent`.)
  - **`nukeAgentList`** (`ib nuke` and `nukeAllAgents`) — **always the coalesced path.** `ib nuke <id>` (even a single leaf), `ib nuke <manager>` (manager + descendants via `getDescendantsRecursive`), and `nukeAllAgents` ALL flow through `nukeAgentList`, which cannot distinguish a 1-agent nuke from an N-agent nuke. It therefore **accumulates** the pruned pairs across its whole loop and emits **one coalesced notice per affected team** afterward — even for a single-agent nuke (which simply yields a `1 member left @<team>` coalesced notice). It never emits a per-agent `fromAgent: <departed-id>` notice.
- **Sender attribution — stamp explicitly, do not auto-detect.** A **per-agent** leave notice (retire, merge) MUST set `fromAgent` explicitly to the **departed agent's id** (the explicit-sender path, like `--from` in §4.1; `resolveSenderId` cwd auto-detection is unusable — the departed worktree is gone and the emitter is the teardown process). A **coalesced** notice (any nuke) is stamped as a system send (the `@system` sentinel, or the no-`fromAgent` user form, §4.1), not any one departed id, and its body names the count, e.g. `3 members left @<team>`.

| Departure path | Membership prune (`archiveAgent`) | Notice (emitting `ib-commands.ts` function) |
|---|---|---|
| `ib retire` (one agent) | prune + return pruned pairs (via `teardownAgent`) | `retireAgent` → one per-agent leave notice, `fromAgent: <departed-id>` |
| `ib merge` (one agent) | prune + return pruned pairs (`archiveAgent` direct — no `teardownAgent`) | `mergeAgent` → one per-agent leave notice, `fromAgent: <departed-id>` |
| `ib nuke <id>` (single leaf) | prune + return pairs (via `nukeAgentList`→`teardownAgent`) | `nukeAgentList` → **coalesced** per-team notice (`1 member left`), system sender |
| `ib nuke <manager>` (manager **+ descendants** via `getDescendantsRecursive`) | prune + return pairs per agent | `nukeAgentList` accumulates → **one coalesced** per-team notice, system sender |
| `nukeAllAgents` (bulk) | prune + return pairs per agent | `nukeAgentList` accumulates → **one coalesced** per-team notice, system sender |
| `ib pause` (stops Claude + tmux, does **not** archive) | **none** — pause is not teardown; agent keeps its dir/id and can resume | none — a paused agent stays a member (see below) |
| Manual `rm -rf` / machine crash mid-run | **none at departure** — never reaches `archiveAgent` | none at departure; cleaned up by the silent lazy prune below |

**Empty-survivor carve-out:** when a teardown removes the *last* member(s) of a team (e.g. `nukeAllAgents` tears down every member), there is **no one left to notify** — the coalesced notice for that team is simply not sent (an empty recipient set, consistent with §16.4's empty-set no-op). The team still persists empty (§16.3); it is the roster, not the team, that emptied.

**Paused members retain membership** (the `ib pause` row): a paused agent is dormant, not gone, so it stays in the team. Two consequences are specified: (a) it is **not** lazy-pruned, because its agent directory still exists (lazy prune keys on dir-existence, not run state); (b) a team message sent while it is paused is **enqueued to its outbox** and delivered on resume, exactly as a point-to-point `ib send` to a paused agent would be (§4.1.1) — the fan-out does not skip a paused member or treat its missing tmux session as an error. [^needs review] If product intent is that a paused agent should appear "absent" to the room, that is a separate feature (a per-member dormant flag) and is out of scope here — flagged so it is a conscious choice.

**Lazy pruning.** When a member's agent directory no longer exists,
`ib send @<team>` and a direct `ib roster` remove that member from the
stored roster. This repairs membership after a manual deletion or a crash.
A worktree agent's watchdog filters stale members from its read-only roster
snapshot and leaves the stored team intact. Only teardown emits leave
notices, so later roster reads cannot send a duplicate notice.

**Pruning never errors a send:** a fan-out that encounters dead members prunes them (under the lock, §16.2) and delivers to the rest.

The lifecycle handler that performs a teardown owns the team leave notices,
including when the watchdog invokes that handler for a brokered command.
Watchdog roster reads filter the displayed membership without sending notices.

### 16.6 Session-Start Awareness (Hook Integration)

Mechanical delivery is necessary but not sufficient: an agent must *know* it is in a team and that replying to the room means `ib send @<team>` rather than a point-to-point reply to whoever it thinks sent the last message. Without this, the "room" illusion collapses into point-to-point messaging.

The session-start hook (§6, `session-start.ts`) injects team awareness, analogous to the existing "Talking to other agents" block. **The pointer alone is not enough.** An agent's strongest default signal is "the last message came from `<agent-id>`, so reply to `<agent-id>`" — point-to-point. Overcoming that default requires more than a passive pointer to `ib roster`; the injection must be **imperative and explicit** about the reply target. The block therefore combines three things:

- **Membership + live-roster pointer:** the block names which team(s) the agent belongs to and instructs it to run `ib roster @<team>` to see current teammates — it does **not** enumerate a static teammate list (which would go stale as members join/leave mid-session). This mirrors how the existing block points agents at `ib list`.
- **Imperative reply rule (the key part):** explicit wording, not a hint — e.g. *"You are in team `@<team>`. When you reply to something a teammate said in the team, send your reply to the WHOLE room with `ib send @<team> \"...\"` — do NOT reply only to the individual agent who messaged you. Use `ib send <agent-id>` only when you specifically intend a private, one-to-one message that the rest of the team should not see."* This directly counters the point-to-point default rather than relying on the agent to infer it.
- **Per-message reinforcement — and resolving the prefix tension:** the delivery prefix `[sent by <agent-id> in @<team>]:` (§16.4) carries the `@<team>` token in every inbound message, reinforcing the reply target continuously, not just once at session-start. But the same prefix also names `<agent-id>` prominently, which on its own pulls *toward* the point-to-point default (the agent sees a specific sender and wants to answer that sender). The imperative rule must therefore explicitly teach how to **read** the prefix: the `<agent-id>` is **who spoke in the room**, and the `@<team>` is **where to reply** — answering goes to `@<team>`, not to `<agent-id>`, unless a private reply is intended. The prefix and the rule are co-designed: the prefix deliberately puts the room token *after* and alongside the speaker so "in @<team>" reads as the context the message lives in. [^needs review] Exact imperative wording is subject to tuning in review; the *requirement* is that it be imperative, name `ib send @<team>` as the default reply action, and explicitly disambiguate "who spoke" (`<agent-id>`) from "where to reply" (`@<team>`) — not merely point at `ib roster`.
- **Mid-session joins:** session-start fires once. An agent added to a team *after* it is already running learns the protocol from the join notice (§16.4.1), which carries the same imperative `ib send @<team>` reply instruction (not just the `ib roster` pointer).

**Implementation reality (not a template edit).** [^callout] The existing "Talking to other agents" block is a **static** `{{...}}`-templated layer body in `~/.itsybitsy/agent-types/_all.md` with no per-agent data. Team membership is **dynamic per agent**, so this is **net-new code** in `generateInstructions` (`session-start.ts`) — either an appended built block computed in code, or a `{{teamMembership}}` template variable populated by code that scans `~/.itsybitsy/teams.json` for `ctx.agentId`. The "analogous to" framing is about placement and tone, not about it being a static-template change.

### 16.7 Cross-Cutting Impact (Four-Perspective Checklist)

Per the project's required review checklist, teams touch each perspective as follows:

1. **General agent functionality** — new user-tier state (`~/.itsybitsy/teams.json`); agent teardown gains a membership-pruning step. No change to how agents are spawned or to `meta.json` shape (team membership is stored centrally, not per-agent, so a coordinator restart or agent re-read does not lose it).
2. **Hooks** — `session-start.ts` gains a team-awareness injection (§16.6). No other agent-session hook is affected; the path-check, stop, permission-denied, and intercept-task hooks are team-agnostic.
3. **Watchdog** — **no changes required.** The watchdog never tears down agents (it only notifies a manager/spawner), so it never reaches the team-prune point; leave-notices are emitted by the `archiveAgent`/CLI teardown path instead (§16.5). Nudge timing, rate-limit recovery, and state detection are all unaffected. This corrects an earlier draft that incorrectly assigned the watchdog a leave-notice role.
4. **`ib watch` / dashboard** — minimum viable: the info panel for a selected agent surfaces its team membership(s) ("member of: @backend"). A dedicated team-chat pane/view was explicitly **deferred to a later phase** — the registry and fan-out are usable from the CLI without it. That deferred dashboard work is **now fully specified in §17** (Teams panel as a focus stop, the cross-repo Teams tree, the shared team-channel chat box, and the cross-cutting/affected-files impact).

### 16.8 Affected Files and Modules

| Module | Changes needed |
|--------|---------------|
| `src/teams.ts` (new) | Registry read/write (`~/.itsybitsy/teams.json`) with **`.teams.lock`** read-modify-write serialization (§16.2, mirrors `acquireOutboxLock`), roster, name allowlist validation (§16.1, mirrors `validation.ts`), collision check (reserved-set **union** of `SYSTEM_AGENT_ID` + literal `coordinator` + `BARE_RENDERED_SENTINELS` members, plus repo basename **and nickname**, all **case-SENSITIVE** `===` to match the resolver), name normalization (strip leading `@`), eager + lazy prune helpers. |
| `src/index.ts` (`resolveTarget` + `ib send` call site) | **Add a team branch** to the send-target resolver, ordered `@system` → `@coordinator`/`@<repo>` → team, reached **before** the unknown-`@name` hard-error; return a shape that expresses multiple recipients (or route team sends down a dedicated per-member `sendMessage` loop). **Also bypass the call-site `if (!resolvedAgent) process.exit(1)` single-recipient guard for team targets** — a known team with an empty recipient set is success, not exit-1 (§16.4 item 3). This is the change that makes `ib send @<team>` actually fan out — it does **not** work for free. |
| `src/ib-commands.ts` | Team-send fan-out (per-member `sendMessage`, excluding sender, empty-set → "no recipients in @<team>" success). `deliverMessage` prefix extension (`in @<team>`, drains the new `team` field at §4.1.1's drain-time). New commands: `teamCreate`, `teamAdd`, `teamRemove`, `teamList`, `teamDelete`, `roster` (nonexistent-team errors per §16.3). **Leave-notice fan-out lives here (this layer has `listRepos()`):** `retireAgent` and `mergeAgent` each emit a per-agent leave notice with **explicit `fromAgent: <departed-id>`** after their teardown returns the pruned pairs; `nukeAgentList` accumulates pairs across its loop and emits the **coalesced** per-team notice (system sender). Plus join-notice + `ib team remove` per-agent leave-notice (persist-then-notify, §16.4.1/.2). |
| `src/outbox.ts` | `OutboxMessage` gains optional `team` field — **and BOTH field-by-field reconstruction sites must carry it through**: `enqueueOutbox` (drops `team` at WRITE time) AND `readOutbox` + its line type-guard (drops `team` at READ time). Each rebuilds an explicit `{id, message, fromAgent, raw, enqueuedAtMs}` literal rather than spreading, so a new field is silently lost at *both* ends unless both are patched (§16.4 trap). Add a regression test that enqueues a team message and asserts `team` survives the full enqueue→read round-trip. |
| `src/agent-lifecycle.ts` | **`archiveAgent`** prunes the torn-down agent from all teams (under `.teams.lock`), beside `deleteAgentOutbox` — and **widens its return** (currently `string \| null`, the archive path) to ALSO carry the pruned `(team, removed-id)` pairs (widen, don't replace — existing archive-path callers must keep working); it emits NO notice and needs no `repos` data (it lacks it). **`teardownAgent`** likewise widens its `boolean` return to **thread the pruned pairs up** to its `ib-commands.ts` caller; it does NOT emit notices (it has only a single `repoPath`, no `listRepos()`). No `suppressLeaveNotice` flag — single-vs-bulk is decided by *which command* fans out (see `ib-commands.ts` row), not by a lifecycle-layer parameter. `ib pause` does NOT prune. |
| `src/hooks/session-start.ts` | Inject team-awareness block — **net-new dynamic code** in `generateInstructions` (not a static-template edit), scanning `teams.json` for the agent's ID; imperative reply rule naming `ib send @<team>` (§16.6). |
| `src/registry.ts` / repo-add path | **Hard-refuse** adding a repo whose basename/nickname collides with an existing team name (§16.1) — not a soft warning. |
| `src/validation.ts` | New `isValidTeamName()` allowlist helper (or reuse the agent-id allowlist), used by `teamCreate` (§16.1). |
| `src/tui/dashboard.ts` (later phase) | Surface team membership in the info panel; full team view deferred. |

---

## 17. Teams in the Dashboard (`ib watch`)

§16 built the Teams data layer, the `ib send @<team>` fan-out, the `ib team`/`ib roster` commands, and the join/leave notices — all usable from the CLI. §16.7.4 deferred the dashboard surface. §17 specifies that deferred work: a **Teams panel** that shares the sidebar's tree region with the existing Agents tree, a cross-repo **Teams tree** grouped by team, team-aware **selection / send-target / info** behavior, and a **shared team-channel chat box** rendered in the main area — backed by a new per-team `*.channel.jsonl` persistence layer that mirrors the proven `outbox.ts` append/read discipline (§4.1.1).

Like Teams itself (§16), this is a **TypeScript-only** feature with no bash reference equivalent. It builds on the dashboard architecture in §11–§13: the resizable sidebar (`SidebarComponent`, `src/tui/sidebar.ts`), the focus system (`FocusManager`/`FocusTarget`, `src/tui/focus.ts`), the discriminated `Selection` union (`src/tui/selection.ts`), the `AgentTreeComponent` (`src/tui/agent-tree.ts`), and `layout.json` persistence (`src/tui/layout.ts`). It reuses the `@`-sentinel address namespace and `teams.json` schema from §16 verbatim — the dashboard is a **reader and a sender**, never a new owner of team state.

**One new persistence file pair (`<team>.channel.jsonl` + `<team>.log`) and a new send-path append are the only non-dashboard changes.** Everything else is sidebar/focus/selection/main-area wiring. The cross-cutting impact (§17.5) is therefore almost entirely in the `ib watch` perspective.

### 17.1 Teams Panel as a Focus Stop (the toggle)

The sidebar's tree region (the top section that `SidebarComponent.renderNormalLayout` fills with the `Agents` separator + `AgentTreeComponent`, `src/tui/sidebar.ts`) is **shared** between the existing Agents tree and a new **Teams tree**. They are **two ordered focus stops occupying the same screen region** — only the focused one renders. Agents is the default resting view (§13.6 keeps `agent-tree` as the initial focus). This realizes the settled design: the Agents panel *upgrades* into a Teams view that **replaces** it when selected, rather than adding a third always-visible sidebar section.

**New `FocusTarget`.** Add `"teams-tree"` to the `FocusTarget` union (`src/tui/focus.ts`). `teams-tree` is **NOT** in `FOCUS_ORDER` — it is reached via dedicated keys, not by Tab cycling.

```
FOCUS_ORDER:  agent-tree → info → active-agent → right-pane → repo-coordinator
```

Concretely, `FOCUS_ORDER` becomes `["agent-tree", "info", "active-agent", "right-pane", "repo-coordinator"]` (same as before §17, with `repo-coordinator` still in `skipTargets` by default). `teams-tree` is a valid `FocusTarget` — `setFocus("teams-tree")` works — but `cycle(+1/-1)` never lands on it.

**Switching sidebar tabs — the `1` / `2` / `3` keys.** Three dedicated top-level keys pick which tab the sidebar's tree region shows (`sidebarMode`, axis 1 of the three-axis model below). The tab line reads `Agents`, `Teams`, `Favorites`, in that order:

- **`1`** → Agents (the sidebar tree region renders the Agents tree).
- **`2`** → Teams (the sidebar tree region renders the Teams tree).
- **`3`** → Favorites (the sidebar tree region renders the Agents tree with its favorites filter on — see **Favorites tab** below).

The first design used `0` (Teams) and `1` (Agents) and moved focus directly (`setFocus("teams-tree")` / `setFocus("agent-tree")`). `0` is no longer bound. How focus moves today is specified in Phase 3 below.

These are top-level dashboard keys, mirroring the gating of the existing Tab handler:

- **Suppressed when a dialog is open** (the `handleDialogInput` early-return at the top of `handleInput` already covers this).
- **Suppressed when an input sub-focus is active** (e.g. `active-agent` / `coordinator` / `repo-coordinator` in `subFocus === "input"`). Those panels' sub-focus blocks return before reaching the top-level key handlers, so `1` / `2` / `3` typed into the input field are captured as text, not as tab switches. The tab handler lives at the same scope as the Tab handler in `handleInput` and relies on the same early-return gating.
- **Suppressed while the info panel's repo-notes editor is active** (focus `info`, a repo header selected, `subField === "notes"`). The tab handler sits AFTER the notes-editor block, so the editor consumes a typed digit first (e.g. `port 3000`).

The toggle preserves each panel's selection (§17.1 independent-selection invariant): pressing `2` switches focus only, the Agents tree's selection is untouched, and pressing `1` switches focus back without disturbing the Teams tree's selection. *(Superseded by Phase 2 of the three-axis model — see the **Three-axis model** paragraph below. After Phase 2, selection becomes a single global axis decoupled from sidebar visibility, so the "preserves each panel's selection" framing is replaced by "the global selection persists across toggles; the visible tree mirrors it visually when it can.")*

**Three-axis model (Phase 2, current).** The original §17.1 conflated *which tree the sidebar shows* with *which panel has focus* — pressing the Teams key (then `0`, now `2`) both made the Teams tree appear AND moved focus onto it, so Tab cycling would replace the visible tree as a side-effect. The settled mental model now treats these as **three independent axes**:

1. **Sidebar visibility — `sidebarMode: "agents" | "teams" | "favorites"`.** Controls which tab the sidebar renders in its tree region. Switched by the `1` (agents), `2` (teams) and `3` (favorites) keys. `"favorites"` renders the Agents tree with its favorites filter on (see **Favorites tab** below). Tab cycling never changes it. Defaults to `"agents"` on startup; not persisted.
2. **Focus.** Which panel receives keyboard input. Cycled by Tab / Shift+Tab through `FOCUS_ORDER`. Independent of sidebar visibility — pressing `1`/`2`/`3` does NOT move focus (Phase 3 adds the one exception: a focus target missing from the new cycle), and Tab cycling does NOT change which tree is visible.
3. **Global selection — `activeSelectionSource: "agents" | "teams"`.** Names which tree owns the global selection. It has its own type (`SelectionSource`, `src/tui/sidebar.ts`) because only two trees exist — the Favorites tab is a view of the Agents tree. The effective selection is the `selection` getter of whichever tree this points to (an agent, a repo header, the system coordinator, a team anchor, a team member, or null). Drives the info panel, the main area's middle (tmux / chat / team channel) pane, and the right pane. Changed by `j`/`k`/`J`/`K` (sets it to the navigated tree: `"teams"` in the Teams tab, `"agents"` in the Agents and Favorites tabs) and by jumps that force-select in a specific tree (the `@`-fuzzy jump and the QUESTIONS `g`-go-to-agent both write `activeSelectionSource = "agents"`, and switch `sidebarMode` from `"teams"` to `"agents"`; the Favorites tab is kept). Switching tabs NEVER changes `activeSelectionSource`. Defaults to `"agents"` on startup; not persisted.

Phase 1 (merged) decoupled axis 1 from axis 2. **Phase 2 (current) decouples axis 1 from axis 3:** `sidebarMode` is the user's choice of which sidebar tree to look at, and `activeSelectionSource` is the user's choice of which tree owns the selection that drives the info / main / right panes. They are independent — one can show a tree whose selection is inert (the visible-but-inactive tree renders without a highlighted row), and the other can drive the panes from an invisible tree.

- **Selection persists across visibility toggles.** Pressing `2` after navigating to an agent makes the Teams panel visible but leaves the agent as the active selection — the info / main / right panes still drive off that agent. Pressing `2` then j/k flips the active source to teams; pressing `1` (or `3`) then leaves the team as the active selection while the sidebar shows agents (or favorites).
- **j/k always navigates the visible tree.** The newly-navigated tree becomes the active source (the user just declared what they're selecting by moving the cursor in this tree). j/k from a no-selection state in the visible tree selects the first or last row of that tree, and that tree becomes active.
- **The visible tree renders its selection highlight whenever it has a selection.** The mirror (next bullet) keeps the inactive tree pointing at the same effective selection when possible, or `deselect()`s it when there's no counterpart — so highlighting can be unconditional on `hasSelection` rather than gated on whether this tree is the active source. An agent that lives in BOTH trees lights up in BOTH; an agent that lives in only one tree (e.g. not a member of any team) lights up only there; a team anchor / repo header / system coordinator lights up only in its owning tree. The `suppressSelection` flag is retained for the QUESTIONS dimming case on the Agents tree (and as a future hook for the Teams tree), but is NO LONGER set as a function of `activeSelectionSource !== sidebarMode`.
- **Visual mirror on every selection change (`mirrorSelectionToVisibleTree`).** Called from `syncSelectedAgent()` — the dashboard-wide "selection changed" chokepoint — so every entry point (j/k, `1`/`2`/`3`, `@`-fuzzy jump, `g`-go-to-question) re-mirrors automatically. The mirror pushes the **active source's** selection into the **inactive** tree: if the active selection is an *agent* that appears as a team-member row in the Teams tree, that member row is selected (visual only; matched by full id, `selectMemberByKey`, so another repo's agent with the same id never lights up — see **Row keys**); if the agent is in multiple teams, the first team (by stable `listTeams()` order) wins. If the active selection is a *team* anchor, a *repo header*, or the *system coordinator*, the other tree has no counterpart and is `deselect()`ed. The mirror NEVER changes `activeSelectionSource` — it is a render-time hint, not a source-of-truth change. Note that this means the inactive tree never holds a stale pointer to something other than the effective selection: navigating to a team clears any prior Agents-tree coord pointer, navigating to an agent in the Teams tree updates the Agents tree, etc.
- **`@`-fuzzy jump and `g`-go-to-question-agent are Agents-panel operations.** Both call `setActiveSelectionSource("agents")` before selecting, and `setSidebarMode("agents")` when the Teams tab is showing, so the jumped-to agent is the visible and active selection. Even if the user was on the Teams panel with a team selected, the jump pulls everything back to the Agents tree — the rule "the jump always lands in Agents" extends from focus to all three axes. The Favorites tab already shows the Agents tree, so a jump from it stays in Favorites; the selected-row carve-out (see **Favorites tab**) keeps a non-favorite target visible. The `@` candidate list is built from `unfilteredList` (the rows with neither the V filter nor the Favorites view on), so it offers every row whatever the tree hides: choosing a row the V filter or the Favorites view hides selects it, the selected-row carve-out shows it, and the filter stays on.
- **`s`-send team fan-out is gated on the active source.** The `@<team>` fan-out branch in `handleSend` fires only when `activeSelectionSource === "teams"` AND the Teams tree's selection is `{ kind: "team" }`. A team selection that lingers in the Teams tree while the Agents tree is the active source falls through to the agent send path — there is no stale-team-send hazard.

**Worked example (Adam's spec).** Starting from a fresh dashboard with the first agent auto-selected:

1. An agent is the active selection. `sidebarMode=agents`, `activeSelectionSource=agents`. Info / main / right show the agent.
2. Press `2`. `sidebarMode=teams`, `activeSelectionSource` still `=agents` — the agent is still the active selection. The Teams tree appears in the sidebar. If the agent is a member of a team, that team-member row is visually highlighted (mirror); otherwise, the Teams tree renders with no highlight. Info / main / right still show the agent.
3. Press j (or k). j/k navigates the visible tree (Teams). The first team row is selected; `activeSelectionSource=teams`. Info now shows team metadata; main shows the team channel.
4. Press `1`. `sidebarMode=agents`, `activeSelectionSource` still `=teams` — the team is still the active selection. The Agents tree appears in the sidebar but renders with **no row highlighted** (the mirror `deselect()`s it because a team anchor has no Agents-tree counterpart). Info / main still drive the team channel.
5. Press j. j/k navigates the visible tree (Agents). The first agent under the cursor is selected; `activeSelectionSource=agents`. Info / main return to that agent.

**Implementation references.** `activeSelectionSource` is a public field on `DashboardComponent` (`src/tui/dashboard.ts`). The resolver in `syncSelectedAgent` reads it (`const teamsActive = this.activeSelectionSource === "teams"`). The mirror lives in `mirrorSelectionToVisibleTree()` and is invoked at the TOP of `syncSelectedAgent()` — that single chokepoint covers every entry point (j/k, J/K, `1`, `2`, `3`, `@`-fuzzy jump, `g`-go-to-question), so each path only has to update the active tree's selection and call `syncSelectedAgent()`. The render path no longer sets `agentTree.suppressSelection` / `teamsTree.suppressSelection` as a function of `activeSelectionSource`; the only remaining writer of `suppressSelection` is the QUESTIONS mode dim on the Agents tree. The ActionCtx setters `setActiveSelectionSource` and `setSidebarMode` are arrow properties on the dashboard so the `@`-fuzzy jump and `g`-go-to-question-agent handlers can write both axes through the ctx. `setSidebarMode` is the single writer of `sidebarMode`: the `1`/`2`/`3` handlers use it too.

The legacy `"teams-tree"` focus target is retained in the `FocusTarget` union so existing callers compile, but the dashboard never settles focus there — if a tab keypress is observed while focus is already on `"teams-tree"`, focus is reset to `"agent-tree"`. Phase 3 reintroduces `"teams-tree"` as a Tab-reachable target whose inclusion in cycling depends on `sidebarMode`.

**Three-axis model (Phase 3, current).** Phase 3 makes **Tab cycling sidebar-mode-aware** — the third axis becomes load-bearing on Tab behavior. The Phase 2 selection model (axis 3) is untouched; Phase 3 only changes which `FOCUS_ORDER` `cycle()` consults and how `1`/`2`/`3` move focus between the two heads (`agent-tree` ↔ `teams-tree`).

- **Two Tab orders.** `focus.ts` exports two cycling orders. `FOCUS_ORDER` = `["agent-tree", "info", "active-agent", "right-pane", "repo-coordinator"]` (the agents-mode order, unchanged from Phase 2; the Favorites tab uses it too, because it shows the Agents tree). `TEAMS_FOCUS_ORDER` = `["teams-tree", "info", "active-agent", "right-pane"]` (the teams-mode order, new in Phase 3). `repo-coordinator` is **omitted** from teams-mode because a repo header is never a team selection — there is nothing for a repo-coordinator focus stop to address. The middle pane stop (`active-agent`) is **shared** between both orders and represents "the main-area pane" regardless of whether it currently renders an agent tmux pane or a team channel.
- **Mode precedence (coordinator > teams > agents).** `FocusManager.cycle()` picks its order in this priority: `coordinatorMode === true` → `COORDINATOR_FOCUS_ORDER` (regardless of `sidebarMode`); else `sidebarMode === "teams"` → `TEAMS_FOCUS_ORDER`; else (`"agents"` or `"favorites"`) `FOCUS_ORDER`. Coordinator mode wins because a system-coordinator active selection IS coordinator mode — the user can still press `2` to view the Teams tree, but Tab respects coord mode.
- **`FocusManager.sidebarMode` mirrors the dashboard.** `FocusManager` has its own `sidebarMode: SidebarMode` field (default `"agents"`). The dashboard's `setSidebarMode` setter — used by the `1`/`2`/`3` handlers, the `@`-fuzzy jump and `g`-go-to-question-agent — writes into `focusManager.sidebarMode` whenever `dashboard.sidebarMode` changes, so `cycle()` always picks the correct order. The same setter turns the Agents tree's favorites filter on for `"favorites"` and off otherwise (`agentTree.setFavoritesOnly`), at key time, so j/k right after `3` already walk the filtered list.
- **Focus transitions on `1`/`2`/`3`.** When `2` (enter teams mode) is pressed — from the Agents or the Favorites tab: if focus is on `agent-tree` (the head of the agents cycle) or `repo-coordinator` (agents-only target), focus moves to `teams-tree` — the natural mirror. Shared targets (`info`, `active-agent`, `right-pane`) stay where they are. When `1` (enter agents mode) or `3` (enter favorites mode) is pressed: if focus is on `teams-tree`, focus moves to `agent-tree`. Other targets are unchanged (moving between Agents and Favorites never moves focus — both use the agents cycle). The rule: **focus moves only when the current target would not exist in the new cycle.** Shared targets are preserved. Each handler then calls `syncSelectedAgent()` and requests a render.
- **Coordinator mode.** `COORDINATOR_FOCUS_ORDER` (`["agent-tree", "info", "coordinator"]`) is the restricted Tab order used when the system coordinator is selected (§12.1.4). It wins over `sidebarMode === "teams"` (a coordinator active selection cannot meaningfully Tab to teams-tree as a focus stop in teams mode — the user can still press `2` to view the Teams tree, but Tab still respects coord mode). `teams-tree` is not in `COORDINATOR_FOCUS_ORDER`; the `1`/`2`/`3` keys still switch `sidebarMode` in coordinator mode, but Tab cycling stays within agent-tree/info/coordinator.
- **Skip behavior.** `skipTargets` (default `{"repo-coordinator"}`) applies to whichever order is active. Since `repo-coordinator` is not in `TEAMS_FOCUS_ORDER` at all, the skip is a no-op in teams mode — but it still gates correctly in agents mode (skipped unless the right pane is in REPO mode).

**Favorites tab (current).** The third sidebar tab (`3`, `sidebarMode === "favorites"`) shows only the agents the user has marked as favorites, plus everything they manage, plus the system coordinator.

- **A view, not a tree.** The Favorites tab renders the SAME `AgentTreeComponent` as the Agents tab, with its `favoritesOnly` flag on (set by `setSidebarMode`). There is no separate tree and no separate selection: the selection, the `agent-tree` focus target and `FOCUS_ORDER` are shared with the Agents tab, and j/k/J/K in the Favorites tab set `activeSelectionSource = "agents"`.
- **Favorites.** `AgentTreeComponent.favoriteAgentIds` (a `Set` of fully qualified ids `<machine>/<repo>/<agent>` — the row keys, see **Row keys** below; `isFavorite(agent)` checks one). Persisted in `layout.json` as `favoriteAgentIds` (§13.7), restored in `applyLayout()` and written by `persistLayout()`. `loadLayout` keeps only the entries that are fully qualified ids (three non-empty `/`-separated segments) and silently drops the rest, such as a bare id saved before row keys were qualified; there is no conversion, the user favorites again. Ids of agents that no longer exist are kept; there is no pruning. Local keys start with this machine's clean name, so `applyLayout()` rewrites a favorite whose first segment cleans to that name, and is not already it (`MacBook Pro/web/agent-1` → `macbook-pro/web/agent-1`), to the clean name. Every other favorite, including a remote one keyed by a peer's stored name, is kept as saved. `layout.json` is not rewritten on load; the next save writes the new keys.
- **Which rows show** (`visibleList` with `favoritesOnly` on):
  - An agent shows iff it is a favorite OR any ancestor in its `meta.manager` chain is a favorite — so a favorite's descendants in the same repo show, recursively. The chain is followed through the manager links (`meta.manager`), not through the drawn tree: the tree enters a manager cycle at its first member (§20.5), so a member can be drawn above the agent it names as its manager, and favoriting any member of a cycle shows every member. A hidden repo coordinator is part of the chain, though it has no row: favoriting the agent that manages a coordinator shows the agents the coordinator manages, and favoriting the coordinator (from the Teams tab) shows them too. A manager is always in its agent's own repo (`ib new-agent` resolves it in that repo's agents dir), so each manager is looked up, and checked, by its full id in the agent's repo: the same id in another repo is another agent. Agents a favorite spawns in other repos (`ib new-agent --repo` records only `meta.spawned_by`, never `meta.manager`) are not shown. The walk is cycle-guarded: it ends where the chain comes back to an agent it has passed. A manager that is gone from the flat list (retired or merged — `ib retire` / `ib merge` do not cascade, so its children stay as orphans in the same repo) still counts when its full id is a favorite, so the orphans of a gone favorite manager keep showing; the walk ends at the gone manager because its own manager is unknown.
  - A repo header shows iff at least one of its agents shows. Pins do not apply (they are a V-filter concept), so a pinned repo without favorites is hidden.
  - The system-coordinator row always shows, first, as in the Agents tab (also under V). It is not an agent, so it can never be a favorite (see the `.` key below).
  - A parent-header shows only while it still has a surviving repo header (`pruneEmptyParentHeaders`).
  - Connectors are drawn again for the shown rows (`drawForest`, src/tui/agent-forest.ts), as in running-only mode, because hidden managers and siblings break the precomputed ones.
  - A remote favorite and its same-peer, same-repo descendants show under the shared or remote-only repo header, by the same manager-chain rule. Remote rows use the Agents tab’s italic styling and dim when the peer is offline. If a snapshot drops the agent, its row disappears and its favorite id stays saved.
  - A selected remote agent stays visible with its repo header until the selection moves away. A selected remote-only header stays visible on its own. A selected paired coordinator stays directly beneath the local `@system` row until selection moves away, showing its italic machine name and colored link status (§20.5).
- **Selected-row carve-out.** The selected row, including a paired coordinator, a non-favorite agent or a favoriteless repo header, stays visible until the selection moves away (it is derived from the selected id on each `visibleList` read, like the running-only agent carve-out). So switching to the Favorites tab never changes the global selection, and unfavoriting the selected agent keeps it on screen until j/k moves on. Selection re-resolves when the flag flips (`setFavoritesOnly`) and when a favorite is toggled (`toggleFavorite`), as `setRepoFilter` / `togglePinnedRepo` do.
- **Composition with V.** The favorites pass runs first, then the existing `repoFilter` pass; a repo header left with no shown agent after both passes is dropped (the selected header is kept).
- **Empty view.** When no agent row shows, the tree renders a DIM hint: in an extra row under the rows that do show (the system coordinator, a selected repo header), or instead of `No agents found` when nothing shows at all. The sidebar and the `{`/`}` resize size the tree from `AgentTreeComponent.renderRowCount`, which counts that extra row, so the hint has room unless the user shrank the tree. The hint is `No favorites match the V filter` when any non-archived agent in the flat list passes the favorites rule above (a favorite, a same-repo descendant of one, or an orphan of a gone favorite manager) — only the V filter can have hidden it — and `No favorites — press . on an agent` otherwise (no favorites, or only ids of gone agents that left no agent behind).
- **The `.` key** acts on the effective selection. On a local agent, team member, or remote agent it toggles the fully qualified favorite and shows `Favorited <name>` or `Unfavorited <name>`, using the nickname when set. On a local or shared repo header it toggles the path pin. On a remote-only header it toggles the registry-name pin. Both show `Pinned <repo>` or `Unpinned <repo>`. Each toggle saves the layout on this machine. Both system coordinator rows, a team anchor, and an empty selection show `Select an agent or repo header`.
- **New agents from the Favorites tab.** A local agent made with the new-agent form (`a`) while the Favorites tab shows becomes a favorite on a successful spawn (`addFavorite` with the full id built from this machine's name, the repo's registry name and the id `newAgent` returns; no toggle), and the layout persists. The tab is read when the form opens. An agent made from the Agents or Teams tab is not marked, and neither is a per-repo coordinator (type `repo-coordinator`): it has no Agents-tree row, so `.` could never unfavorite it.
- **The ★ marker.** A favorite agent shows a YELLOW `★` between its type icon and its name — `<icon> ★ <name>` — in every tab, in all three agent-row renderers: the sidebar tree (`formatAgentRow` / `agentNamePrefixWidth` in `src/tui/agent-tree.ts`), the Teams tree's member rows (`formatTeamMemberRow` / `memberNamePrefixWidth`), and the pane-manager rows of the TREE/REPO right-pane content (`formatAgentRow` in `src/tui/pane-manager.ts`). Each renderer counts the star in its name-column width, so the state and age columns stay aligned. Selected rows stay reversed across the star (the `RESET` → `RESET + REVERSE` rewrite).
- **Main area.** The REPO pane's agent list is never filtered; it only shows the ★. The TREE pane mode draws this same `AgentTreeComponent` full-height in the main area, so on the Favorites tab it shows the favorites view (as it shows the V-filtered view).

**Row keys (current).** Every row of the Agents tree is keyed by a stable string that selection, scrolling, `j`/`k`/`J`/`K`, `resolveSelection`, the V and Favorites carve-outs, favorites, the Teams mirror and the `@` jump all match on (`entryKey` in `src/tui/agent-tree.ts`, helpers in `src/tui/row-keys.ts`). Every agent row, local or remote, is keyed by its **fully qualified id** `<machine>/<repo>/<agent>`, so two agents with the same id in two repos, or on this machine and a peer, or on two peers, are distinct rows:

| Row | Key |
|---|---|
| Local agent | `<this machine's name>/<repo registry name>/<agent id>` |
| Repo header (local or remote-only) | `/<lowercased registry name>` |
| System coordinator | `__system-coordinator__` (unchanged) |
| Paired system coordinator, beneath the local coordinator | `<peer id>/@system` (selection survives a peer rename) |
| Remote agent | `<peer's stored name>/<remote repoRegistryName>/<remote id>` |

- **machine** is this machine's clean name for a local row, or the peer's stored name (the one typed when pairing, §20.2) for a remote one. On launch, `ib watch` and `newAgent` (including brokered spawns) initialize `~/.itsybitsy/machine-name`. On first use they derive it from the macOS computer name (`scutil --get ComputerName`), falling back to `os.hostname()` without `.local`, then to `local`. Each candidate is cleaned, and one that cleans to nothing falls through to the next. Exclusive creation lets concurrent initializers share the first saved value. Renaming the Mac preserves the saved identity. Edit the file to rename it. Every read returns the clean form, and the file is never rewritten: a file holding `MacBook Pro` reads as `macbook-pro`. A file whose name cleans to nothing is an error that names the file.
- **Clean names (display vs. command).** `cleanMachineName` (`src/machine-name.ts`) trims a name, then applies the repo-name rules of `repoNameFromFolder` (lowercase, each whitespace run to `-`, every character outside `[a-z0-9_-]` dropped), then cuts it to 32 characters. A peer's clean name is `cleanPeerName` (`src/peers/store.ts`): its stored name cleaned, or its short id when nothing is left. Every name used in a command, a fully qualified id, or text an agent reads is the clean form: `[sent by …]` labels, `ib send`/lifecycle addresses and their suggestions and errors, CLI output, `ib export-logs`, the info panel's `Full id:` row, queue keys of new agents, scheduled prompts. `ib watch` keeps showing a peer's stored (display) name in the tree, the `Machine:` row, dialogs, notices and `watch.log`, and keeps it in `peers.json` and in remote row keys, so remote favorites are unchanged. `ib peer list` shows both names. `ib peer remove` takes the exact stored name or full id, and `ib peer attach` matches the peer in clean form and uses the stored name in its messages. The wire check of an incoming sender id keeps only the safety rules (§20.4), so a peer on an older `ib`, which sends its display name, is still accepted; its `[sent by agent <machine>/…]` label then carries that name.
- **Mixed versions.** Upgrade both machines of a pair. An older `ib` matches a typed machine segment against its pairing names ignoring case, without cleaning. So until it is upgraded, its agents cannot reply to `[sent by agent macbook-pro/…]` from an upgraded machine paired there as `MacBook Pro` (a name with a space or another character the clean form drops), and `ib send macbook-pro/…` there fails with `Unknown machine`. The old machine still reaches the upgraded one by its pairing (display) name, quoted: `ib send "MacBook Pro/repo/agent" …`.
- **repo** is the repo's **registry name** (`RepoEntry.name`, carried on each agent as `Agent.repoRegistryName` and on the header as `repoRegistryName`), never its nickname, so a nickname rename re-keys nothing: the selected header and the favorites of its agents survive it. Registry names are unique for new entries (§9.2). The screen still shows the display name (nickname, else name).
- **agent** is the agent's id. A local agent's manager is looked up by full id in the agent's own repo (`buildAgentTree`, whose nesting the tree keeps and whose manager links the favorites walk follows), so the same id in another repo never nests, inherits a favorite, or shares a connector.
- No local segment holds a `/` (machine names are cleaned, peer names refused, repo names and agent ids validated), and a new peer's clean name never equals this machine's (§20.2), so agent ids on different machines have distinct keys. The leading slash reserves a separate namespace for repo headers, which match by registry name alone, ignoring case. Local and shared headers pin by local path. Remote-only headers pin by lowercased registry name. `resolveSelection` uses the remembered local repo path, the local machine prefix and the coordinator sentinel when it clamps a vanished row.
- The screen shows only the agent's name. The info panel shows a `Full id:` row directly below Git Status for local and remote agents. Commands take this address. For a local agent it is the row key. For a remote agent it is `<peer's clean name>/<repo>/<id>`, which differs from its row key when the stored name is not clean (`Laptop B` → `laptop-b/…`).
- **Rows that share a key.** Duplicates registered before these rules (two repos with one name, two peers with one name) are not migrated, so their rows share keys. The tree remembers the selected local row's repo path next to its key (`selectedRowRepo`: set by index navigation, `selectByRepoPath` and `selectAgent`/`selectAgentByKey`, the agent's or header's own; null for the system coordinator, a remote row and no selection). A local row is the selected one only when its key AND its repo match (`matchesSelection`), so for two local repos with one name:
  - `j`/`k`/`J`/`K` pass the second header (and its agents) instead of jumping back to the first;
  - a refresh keeps the selection on its own row, also when rows are added or removed above it (an agent spawned or retired higher up);
  - under the V filter the sticky reveal, and the selected-row carve-outs of V and Favorites, apply to that row only, never to the hidden other one;
  - when the selected row itself is gone, the selection moves to the row now at its index, as for any vanished row.

  Two remote agent rows that share a key (two peers with one name) have no repo to tell them apart: the current index is kept when the row there has the key, else the first such row wins. Everything keyed on the key alone still treats two rows as one: favorites, the Teams mirror, the info panel's `Full id:`.
- **Selection change.** The dashboard tracks the selected agent by full id (`currentAgentKey`), so moving between two agents with the same bare id in two repos resets and reloads the right pane, the input draft and the info panel; the right-pane loaders' stale-load guards and log caches (`LoadedLogWindow.agentKey`) use the full id too. Input drafts are kept per full id, the agent's and the per-repo coordinator's (whose id comes from its folder's name, §12.2.2, so two repos whose folder names give one id have coordinators with one id).
- **Questions** name their agent by repo and id: the reader tags each question with the `repoPath` of the `user-questions.json` it came from (`PendingQuestion.repoPath`, never stored). The QUESTIONS pane's per-agent list, answer, acknowledge and `g` act on the agent with that id in that repo, and the red name is `questionAgentKeys` (full ids).
- Local message delivery uses the recipient's stored queue key when present and the flat queue path for keyless agents (§4.1.1). CLI arguments accept the qualified forms in §12.3.1. Team membership in `teams.json` stores bare IDs.

**Independent selection — the core invariant.** Toggling focus between Agents and Teams **must not change either panel's selection.** The two panels hold **independent selection state**: the Agents tree keeps its `AgentTreeComponent` selection; the Teams tree owns its own selection (a parallel component, §17.2). `FocusManager.cycle()`/`setFocus()` only move the *focus pointer* — they never call `selectAgent`/`moveSelection`/`moveToRepo` on either tree. This is already how focus works for every other panel; §17 only requires that the Teams toggle preserve it symmetrically.

**Recommendation — a parallel `TeamsTreeComponent`, not a mode flag on `AgentTreeComponent`.** [^needs review] Two implementations were considered:

1. **(Recommended) A new `src/tui/teams-tree.ts` `TeamsTreeComponent`** that reuses the `AgentTreeComponent` *pattern* (a `FlatEntry`-style flat list, `selectedIndex`, `visibleList`, a `selection` getter, `navigate` vs `navigateAnchor`, `MAX_TREE_HEIGHT`, scroll indicators) but groups by **team** instead of repo and owns its own selection state.
2. *(Rejected)* A `mode: "agents" | "teams"` flag on the single `AgentTreeComponent`. Rejected because `AgentTreeComponent` already encodes deep repo-grouping assumptions (the `moveToRepo` anchor logic, `repo-header` rows, repo-path selection ids, the §12.4.2 coordinator integration), and a shared `selectedIndex` would make "independent selection" the hard case rather than the free case — the two views index different flat lists, so one index cannot serve both.

The recommended split keeps `AgentTreeComponent` untouched except for the **no-selection state** below (which the Agents tree needs regardless) and lets `SidebarComponent` render whichever of the two components matches the current focus (`agent-tree` → render `AgentTreeComponent`; `teams-tree` → render `TeamsTreeComponent`). Both are constructed once in the dashboard and held on `SidebarComponent`.

**The Agents tree gains a valid no-selection state.** `AgentTreeComponent` currently *always* points at a row (`selectedIndex` defaults to `0`, and `setFlatList` resets it to `0` on first populate). §17 introduces a genuine **no-selection** state so that the Agents panel does not force a selection the user never made (important now that an `@agent` jump — §17.3 — is the canonical way to force-select an agent). Specify it as a real state, not a sentinel index abuse:

- Add a `hasSelection: boolean` flag (or model `selectedIndex === -1` as "no selection" — pick one consistently; **recommended: a `hasSelection` boolean** alongside the existing index, because so much of the scroll math assumes a non-negative `selectedIndex`). When `hasSelection` is false, the `selection` getter returns `null`, no row renders in reverse video, and `selectedId` is `null`.
- **Startup auto-selects the first agent (user-confirmed); no-selection is a *reachable* state, not the startup state.** On dashboard **startup**, the Agents tree **auto-selects the first agent row** — the familiar pre-§17 behavior is retained (Adam's explicit call when the alternative — an empty Agents panel at launch — was surfaced). The no-selection *machinery* below is still required, but it is reached by the **toggle-back** and **@-jump** flows, not at launch:
  - **Startup select is one-time.** The dashboard's `onUpdate`/wiring selects the first agent on the **very first** populate (the first empty→non-empty transition, guarded by "nothing has ever been selected yet"). It is **not** re-asserted on later refreshes, and it is **never** triggered by a focus toggle.
  - **A focus toggle never auto-selects.** Tabbing Agents↔Teams is a *focus* change, not a populate, so it must not trip the startup select. When the user Shift+Tabs from a selected team back to the Agents panel, the Agents panel keeps whatever selection state it already had — which, after the user has e.g. deselected, can legitimately be **no-selection** (§17.1 independent-selection invariant). This is the case the no-selection state exists for.
  - So: row 0 is selected at launch (familiar), but the panel can still *become* no-selection via the toggle-independence/@-jump flows — and `j`/`k` from that no-selection state behaves as specified below. (§13.6's *focus* default is unchanged — `agent-tree` is still the initially focused panel.)
- **`j`/`k` from no-selection:** `j` selects the **first** visible row; `k` selects the **last** visible row. (After the first move the existing `moveSelection` wrap-around behavior takes over.)
- **`shift+j`/`shift+k` from no-selection:** `shift+j` (forward anchor jump, today `moveToRepo(1)`) selects the **first anchor's** landing row (first repo's first agent, or the coordinator if it sorts first); `shift+k` selects the **last anchor's** landing row. This mirrors the `j`/`k` first/last rule at anchor granularity.
- `setFlatList` must **not** silently re-assert a selection: when the panel is in no-selection and the list is repopulated, it stays in no-selection (today's `wasEmpty` branch that sets `selectedIndex = 0` must be gated on "had a selection before"). An `@agent` jump or a `j`/`k` press is the only thing that leaves no-selection.

**Teams tree initial selection — starts in no-selection.** The Teams tree **starts in no-selection** and owns the **same** no-selection *machinery* as the Agents tree. Note the asymmetry with the Agents tree's *startup auto-select* above is deliberate and correct: the Agents tree is the **initially focused** panel (§13.6), so it gets the one-time launch auto-select; the Teams tree is **never** the initial focus — the user only ever reaches it by Tabbing onto it — so it has no "launch" moment to auto-select at, and forcing a team selection the moment the user first Tabs in would add a selection they never made (the same force-a-selection problem §17.1 removes). The user was explicit that each panel owns its own selection and the toggle preserves it: *"if a team is selected and I shift+tab back to the Agents panel, then no agents should be selected … the selected team/agent stays selected as the user moves between panels."* So the Teams tree mirrors the Agents tree's no-selection rules (below) for its own selection state, and `j`/`k`/`shift+j`/`shift+k` from no-selection behave identically at team granularity:

- **The Teams panel starts in no-selection.** On dashboard startup no team or member row is selected; the `selection` getter returns `null` until the user navigates or a row is otherwise selected.
- **`j`/`k` from no-selection:** `j` selects the **first** visible row (the first team, or first row); `k` selects the **last** visible row. (After the first move the normal `navigate` wrap-around behavior takes over.)
- **`shift+j`/`shift+k` from no-selection:** `shift+j` selects the **first team anchor's** landing row; `shift+k` selects the **last team anchor's** — mirroring the `j`/`k` first/last rule at anchor granularity, exactly as the Agents tree's no-selection `shift+j`/`shift+k` rule does.
- **Empty registry:** the Teams tree is in no-selection by necessity (nothing to select) and renders the empty-state line (§17.2). [^callout] No-selection is therefore the steady state for an empty registry *and* the startup state for a populated one — the two cases share one code path.

### 17.2 The Teams Tree

A **flat-across-repos** tree grouped by **team**. Teams span repos (unlike the repo-grouped Agents tree), so the Teams tree is **not** nested under repo headers — a team is a top-level anchor whose members may live in any repo. It reuses the `FlatEntry`/anchor tree pattern from `AgentTreeComponent`.

**Row kinds.** Define a `TeamFlatEntry` discriminated union analogous to `FlatEntry` (`src/agents.ts`):

```ts
type TeamFlatEntry =
  | { kind: "team-header"; teamName: string; memberCount: number; createdEpoch: number; createdBy: string }
  | { kind: "team-member"; teamName: string; agent: Agent; connector: string };
```

- A **team** is an anchor row (`team-header`), the analogue of today's `repo-header`. It renders bold with a disclosure triangle, e.g. `▾ @backend  (3)`, where `(3)` is the live member count.
- Its **member agents** are `team-member` child rows beneath it (analogous to `{ kind: "agent" }` rows). The same `Agent` object the Agents tree uses is reused, so state/icon/age are identical.

**Building the list.** A `flattenTeamsTree()` helper (sibling to `flattenAgentTree()` in `src/agents.ts`, or co-located in `src/tui/teams-tree.ts`) reads `listTeams()` (`src/teams.ts`, §16.2 — an UNLOCKED pure read) and `readAllAgents()` (`src/agents.ts`), then for each team emits a `team-header` followed by one `team-member` per resolvable member id. **The member state must be the REAL detected state** — run `detectAgentStates()` (`src/agents.ts`) over the resolved member agents before building rows, exactly as the §16.3 `ib roster` fix does. A row must never show `"unknown"` for a member whose state is actually known; `displayState()` (`src/tui/agent-tree.ts`) maps a genuine `"unknown"` to `"running"` for display as it does today. This `detectAgentStates()` pass over the cross-repo member set runs on the dashboard's **existing refresh cadence** (the same per-tick rebuild that re-flattens the Agents tree, §13) — the Teams tree adds no new polling loop, so its cost is bounded by the refresh the dashboard already performs, not a separate timer.

**Member id that no longer resolves.** A member id with no live agent directory is **omitted** from the rendered tree (it is what the §16.5 lazy prune would remove). The Teams tree is a read-only view and must **not** mutate `teams.json` — lazy pruning remains the job of `ib send @<team>`/`ib roster` (§16.5). Showing only resolvable members keeps the tree honest without the dashboard taking the `.teams.lock`.

**Member row format.** Member rows reuse the **exact column order** of `formatAgentRow` (`src/tui/agent-tree.ts`) — icon + name + state + age (compact) and `+ model + prompt/summary` in full mode — so the Teams tree visually aligns with the Agents tree column-for-column. The only difference is that the cross-repo agent identifier is qualified with its repo: `<repo>/<id>` (where `<id>` is `agentDisplayName(agent)` — nickname if set, else id). The model lives in its own column after age, **not** bundled with the repo.

- **Compact mode** (`width <= 60`, the default sidebar width): `<connector><icon> <repo>/<id>  <state>  <age>`. Because the sidebar is narrow, `truncateToWidth` will clip the long `<repo>/<id>` prefix first; that is acceptable (the full data is in the info panel, §17.3). The icon comes from `resolveAgentIcon(agent.meta)`; the state is colored via `getStateColors()` like every other row.
- **Full mode** (wider sidebar): `<connector><icon> <repo>/<id>  <state>  <age>  <model>  <prompt/summary>`, matching `formatAgentRow`'s full-mode order exactly.
- The `<repo>/<id>` name is formatted as `${agent.repoName}/${agentDisplayName(agent)}` — e.g. `frontend/agent-6f61e45b`. The Agents tree omits the repo on each row because it groups by repo header; the Teams tree must add it back as a name prefix because members are cross-repo. Putting the repo on the name (not on the model) keeps the column layout identical to the Agents tree, just with a longer name token.

**Empty team.** A team with 0 members **still renders its anchor** (teams persist per §16.3 even when auto-pruned to empty). The header shows a zero count, e.g. `▾ @backend  (0 members)` (or just `(0)`), and no child rows follow. [^needs review] Exact empty-count wording (`(0)` vs `(0 members)`) is cosmetic and open; recommend `(0 members)` only when expanded/selected and `(0)` in the compact count badge, to match the `(3)` badge form above.

**Empty registry.** When `teams.json` has no teams, the Teams tree renders a single dim placeholder line — e.g. `  No teams (create with: ib team create @<name>)` — mirroring `AgentTreeComponent`'s `No agents found` empty line.

**Navigation (dual, like the Agents tree).** The Teams tree reuses the two-level navigation `AgentTreeComponent` exposes via `moveSelection` (j/k) and `moveToRepo` (shift+j/k):

- **`j`/`k`** move **one row at a time**: team → its first member → … → its last member → next team header → that team's first member → …  (i.e. `navigate(±1)` over the flat visible list).
- **`shift+j`/`shift+k`** move **anchor-to-anchor between teams**: `navigateAnchor(+1)` jumps to the next `team-header`, `navigateAnchor(-1)` to the previous — the analogue of `moveToRepo` cycling repo anchors, where each team is one anchor. Landing on a team header selects the header (a team anchor selection, §17.3). [^needs review] When `shift+j` lands on a team, does it select the **header** or the team's **first member**? Recommended default: **select the header** (so anchor-jump → team-channel view in the main area, the more useful destination), diverging from the Agents tree's `moveToRepo`, which lands on the first *agent* of a repo. Rationale: a repo header has no first-class "view" of its own, but a team header does (the channel). Flagged because matching the Agents-tree convention (land on first member) is the consistency-driven alternative.

**Scroll / height.** Reuse `MAX_TREE_HEIGHT` (7) and the scroll-indicator logic from `AgentTreeComponent.render` (the `▲ N more` / `▼ N more` indicators), so the Teams tree scrolls identically when it exceeds the visible window. Because Agents and Teams share the same sidebar tree region, they share the same height budget from `computeSidebarHeights` (`src/tui/sidebar.ts`) — whichever is focused renders into that budget.

### 17.3 Selection Semantics & the `@agent` Jump

**New `Selection` kind.** Extend the `Selection` union (`src/tui/selection.ts`) with a team-anchor kind; child agents reuse the existing `agent` kind:

```ts
export type Selection =
  | { kind: "agent"; agent: Agent }
  | { kind: "system-coordinator" }
  | { kind: "repo-header"; repoName: string; repoPath: string }
  | { kind: "team"; teamName: string }
  | null;
```

The Teams tree's `selection` getter returns `{ kind: "team", teamName }` when a `team-header` row is selected, and `{ kind: "agent", agent }` when a `team-member` row is selected. (The existing `repo-header`/`system-coordinator` kinds never originate from the Teams tree.)

**Team anchor selected (Teams panel focused, a `team-header` row):**

- **(a) Send dialog targets `@<teamName>`.** The `s`-key send handler (`handleSend`, `src/tui/agent-actions.ts`) currently branches on system-coordinator / repo-coordinator / selected-agent. Add a branch: when the focused panel is `teams-tree` and the selection is `{ kind: "team" }`, the send dialog prompt is `Send message to @<teamName>:` and `onSubmit` routes through the **team fan-out path** (`teamSend`, `src/ib-commands.ts`, §16.4) — i.e. the same code `ib send @<team>` runs, fanning out to all members except the sender. The `s` dialog's `To:` target field (§20.5) is **not** shown for a team target (a team send already fans out; the all-agents broadcast is a different, repo-wide feature). The send is best-effort like every other dashboard send and reports the `teamSend` result string via `setNotice`. **`ActionCtx` extension required:** `handleSend` reads selection only from `ctx.agentTree` today, and `ActionCtx` (`src/tui/agent-actions.ts`) exposes no focused-panel handle and no Teams-tree selection. This branch needs both — it must know the focused panel is `teams-tree` and read the `{ kind: "team" }` selection from the `TeamsTreeComponent`. See §17.6's `agent-actions.ts` row for the concrete `ctx` fields to add.
- **(b) Main area shows the SHARED TEAM CHANNEL view** (§17.4) — the chat box tailing `<team>.channel.jsonl`. The main-area chat box is a new `ChannelPaneComponent` (§17.6) with a **`teamName` field** naming which team's channel to read — parallel to the info panel's `infoPanel.selectedTeam`. The dashboard's selection-sync sets **both** on a team-anchor selection: `infoPanel.selectedTeam` (info-panel team mode, §17.3c) **and** `channelPane.teamName` (the main-area chat box's read target), alongside the existing `rightPane.agent`/`tmuxPane.agent`/`infoPanel.agent` assignments it sets for agent selections. The channel pane then reads `readChannel(channelPane.teamName)` on the refresh cadence (§17.4). On a non-team or no selection, selection-sync clears `channelPane.teamName` (to `null`) so no stale team channel renders.
- **(c) Info panel shows team metadata.** The info panel (`InfoPanelComponent`, `src/tui/info-panel.ts`) gains a team mode (a `selectedTeam: { name, ... } | null` field set by the dashboard's selection-sync, parallel to `isSystemCoordinatorSelected`/`selectedRepoHeader`). It renders: team name (`@backend`), live member count, `created_by` and creation date — both read from the `Team` record (`teams.json` `Team.created_epoch` / `Team.created_by`, §16.2). Format the date with the existing `formatTimestamp` helper (`src/agent-lifecycle.ts`, exported as `_formatTimestamp`) applied to `new Date(created_epoch * 1000)` (epoch is **seconds**, §16.2).

**Teams panel focused with NO selection (the Teams no-selection main area).** Because the Teams tree starts in no-selection and stays there when the registry is empty (§17.1), the focused Teams panel can have `selection === null`. In that state the main area renders an **empty/placeholder view**, parallel to what the Agents panel shows in *its* no-selection state — **not** a stale prior agent's tmux pane. Recommended default: a single dim hint line such as `Select a team to view its channel`, kept consistent with the Agents-panel no-selection main area (the same placeholder discipline, just team-flavored copy). The info panel correspondingly clears its team mode (`selectedTeam = null`) so no stale team metadata lingers. State this explicitly so the implementer renders a deliberate placeholder rather than inventing a fallback.

**Child agent selected (Teams panel focused, a `team-member` row):** behaves **exactly** like selecting that same agent in the Agents panel:

- Main area shows that agent's tmux pane (the normal `tmuxPane` + `rightPane` split).
- The `s` send dialog sends **point-to-point** to that agent (`sendMessage(agent, …)`), not to the team — selecting a member is a window into the individual agent, not the room.
- The info panel shows the normal agent info (stoplights, model, summary) via the existing `InfoPanelComponent.agent` path.

In other words, a `{ kind: "agent" }` selection that *originated* in the Teams tree is **indistinguishable** downstream from one that originated in the Agents tree. The dashboard's selection-sync should funnel both into the same `rightPane.agent`/`tmuxPane.agent`/`infoPanel.agent` assignments (`src/tui/dashboard.ts` ~1170–1180), keyed only on `selection.kind === "agent"`. The one exception is the `x` key, which opens the team-member picker on a member row (see **Team management keys** below).

**Team management keys.** The dashboard uses the CLI command wrappers for team creation, disbanding, and adding or removing live agents (§16.3). When Manage team removes an unresolved member, it uses the exact stored ID and bypasses CLI address resolution. Both removal paths share the audit log, channel SYSTEM record, and leave notices (§16.4.2, §17.4). In the three pickers (team picker, manage team, team-member picker), every removal, disband and retire is behind its own confirm dialog whose default button is Cancel. Manage roster applies adds and removes when the user submits the multi-select.

| Key | Selection | Action |
|-----|-----------|--------|
| `T` | any | Create-team wizard: name → members → optional first message. |
| `t` | an agent (Agents / Favorites tree, or a team-member row) | The agent's **team picker** (`handleAddAgentToTeam`), a fuzzy list in this order: each team the agent is NOT on (selecting one adds it); `Remove from @<team>` for each team the agent IS on (selecting one opens the confirm `Remove <repo>/<id> from @<team>?`, then `teamRemove`); `+ Create new team…`. When no team exists, the picker is skipped and the create-team wizard opens. |
| `t` | a team anchor | **Manage roster** (`handleManageRoster`): a multi-select of every live agent with the current members checked; confirming applies the difference. |
| `x` | a team anchor | **Manage team** (`handleManageTeam`): `Disband team @<name>`, then one removal row per member. A live member shows `Remove <repo>/<id>` and an unresolved member shows `Remove <id>` using its stored ID. |
| `x` | a team-member row, with the Teams tab showing | **Team-member picker** (`handleManageTeamMember`): `Remove <repo>/<id> from @<team>` first, `Retire <repo>/<id>…` second. A per-repo coordinator's row has only the Remove row. |

- **`x` on a member row is not a plain retire.** `x` on a team-member row used to fall through to the retire confirm, deliberately, under the "indistinguishable" rule above. That left the row with no way to drop the member from the team, and put a retire one confirm away from the key that manages the team one row up. `x` now opens the team-member picker. Its first row removes the agent from the team **the row sits under**: an agent on several teams has one row per team, and the `{ kind: "agent" }` selection does not carry the team, so the dispatch reads the row's `{ teamName, agent }` from `TeamsTreeComponent.selectedMember`. Its second row goes into the retire flow of `x` on an agent (the same `Retire agent <id>?` confirm, then `retireAgent`), for the row's agent.
- **No retire for a per-repo coordinator's row.** When the row's agent is a per-repo coordinator (`meta.agentType === "repo-coordinator"`), the picker has no `Retire` row: retiring a repo coordinator is not reachable from a team-member row. The picker still opens, with `Remove <repo>/<id> from @<team>` as its only row, so `x` behaves the same on every member row.
- **This branch follows the visible tab, not the active source.** The picker opens iff `sidebarMode === "teams"` and the Teams tree's selected row is a member row — whether j/k selected it (`activeSelectionSource === "teams"`) or the §17.1 mirror highlighted it (`"agents"`). The user sees the same highlighted row under a team in both cases. A mirrored row counts only when it is the very agent the Agents tree has selected (same id AND repo): the mirror matches by full id, but the Teams list is rebuilt asynchronously and a failed mirror can leave an old row, so `x` then acts on the Agents-tree selection as before (`teamMemberRowForX`). With the Agents or Favorites tab showing, `x` on an agent is the retire confirm as before, also when the Teams tree owns the selection. The team-anchor branches of `x` and `t` stay keyed on `activeSelectionSource` (§17.1).
- **`t` on a member row** (Teams tree owns the selection) hands the row's agent to the team picker, so the picker does not depend on the Agents tree having a row for that agent (a per-repo coordinator has none). All three kinds of entry use that agent; `+ Create new team…` pre-checks it in the wizard's member step and records it as `created_by`.
- **Which agent a roster id means.** `team.members` stores bare agent IDs (§16.2). When two repos contain the same ID, its roster entry belongs to the last live matching agent in registry order. The Teams tree, the team picker, Manage roster, and team sends use that rule. Manage roster checks only that agent's row. The create wizard prechecks the selected agent's repo and ID. Adding the other agent fails validation because the stored ID would route to a different agent. Manage team can remove an unresolved roster row by its exact stored ID.

**Selection-sync becomes focus-aware — a structural change, not "just a branch."** Today `syncSelectedAgent` (`src/tui/dashboard.ts` ~1146–1180) reads selection **exclusively** from `this.agentTree` (`this.agentTree.selectedAgent`, `.selectedRepoHeader`, `.isSystemCoordinatorSelected`, `.flatList`, etc.) — it is **focus-blind**. §17 requires selection-sync to gain a **focus-aware "effective selection" resolver** as a first step: when the focused panel is `teams-tree`, the effective selection comes from the `TeamsTreeComponent`; otherwise it comes from the `AgentTreeComponent` (the existing source). The resolver yields a single `Selection` value, and *that* value is then routed:

- For `{ kind: "agent" }` (originating from **either** tree), through the **existing** `rightPane.agent`/`tmuxPane.agent`/`infoPanel.agent` block, unchanged — the agent-origin path is shared verbatim, as stated above.
- For `{ kind: "team" }` (only ever from the Teams tree), through the **new** team-channel main-area path plus the info-panel team mode (§17.3c) and the channel-pane `teamName` (§17.6) — see the selection-sync assignments in §17.6's `dashboard.ts` row.
- For `null` (the focused tree is in no-selection, §17.1), through the corresponding panel's **no-selection** main area (the agent no-selection placeholder, or the Teams no-selection placeholder above).

This is deliberately framed as a **structural** edit: introduce an effective-selection resolver in front of the existing `this.agentTree`-only reads, rather than bolting one extra `if (selection.kind === "team")` onto a still-`agentTree`-rooted function. Underestimating it as "add a branch" leaves selection-sync unable to read the Teams tree at all.

**The `@agent` jump always force-selects in the Agents panel.** The fuzzy jump hotkey `@` (`handleFuzzyAgent`, `src/tui/agent-actions.ts`) always:

1. switches focus to the **Agents** panel (`focusManager.setFocus("agent-tree")`), and
2. highlights the chosen agent there (`agentTree.selectAgent(agent)`, by its full id, or a remote agent's handle, §20.5 **The `@` jump**, + `syncSelectedAgent()`),

**even if that agent is currently visible as a team member** in the Teams tree. The `@agent` jump is the **only** thing that force-selects an agent in the Agents panel — it sets the Agents panel out of its no-selection state (§17.1). Absent a jump, the Agents panel keeps its own independent selection (or no-selection), untouched by anything happening in the Teams panel. This makes "jump to the agent itself" unambiguous: it is always an Agents-panel operation, never a Teams-panel one. (The fuzzy list searches the system coordinator, the local repo headers, and the agents, local and remote (§20.5 **The `@` jump**), in that order: every selectable Agents-tree row except a remote-only repo header and a peer coordinator. Picking the coordinator calls `agentTree.selectSystemCoordinator()` + `syncSelectedAgent()`, which opens its full-width view; its item reads `coordinator  <state>  <age>  (system coordinator)`, so typing `coor` finds it. Teams are addressed by selecting a team row in the Teams tree, not via the `@`-fuzzy jump. [^needs review] Whether the `@`-fuzzy list should *also* offer team names as jump targets is a possible later refinement; v1 keeps `@`-fuzzy to Agents-tree rows to preserve the "jump always lands in the Agents panel" invariant — a team match would have to switch to the Teams panel, muddying the rule. Flagged.)

**Resize.** The Teams panel resizes the same as the other sidebar panels (§11.3, §13.3.1): `[`/`]` adjust width (focus-aware — when `teams-tree` is focused, width changes apply to the sidebar exactly as they do when `agent-tree` is focused, since the two share the sidebar region), and `{`/`}` adjust the sidebar panel's height by stealing from its neighbor. Because Agents and Teams occupy the **same** tree region, they share one width and one height budget; there is no separate Teams width to resize.

### 17.4 The Shared Team Channel (new persistence — the chat box)

**Problem.** Today `ib send @<team>` fans out to each recipient's tmux scrollback (§16.4); there is **no stored team-message log**, so a chat box would have nothing to render. §17 adds a persistent channel so the main-area team view has a real history to tail.

**Two files per team, under `~/.itsybitsy/teams/`** (a new `teams/` subdirectory beside `teams.json`, located via `getCoordinatorHome()`, `src/coordinator.ts` — the same home that owns `teams.json` and `.teams.lock`):

1. **`<team>.channel.jsonl` — the persistent CHAT HISTORY the chat box tails.** Each `ib send @<team>` (and each dashboard team-send) appends **one** JSON line:

   ```json
   { "ts": 1780166606, "fromAgent": "agent-a1b2c3d4", "message": "ship it" }
   ```

   - `ts` — creation time. [^needs review] Exact unit: **epoch seconds** (recommended, to match `Team.created_epoch` and the §16 convention; `Math.floor(Date.now() / 1000)`). Flagged only because the outbox uses `enqueuedAtMs` (ms); the channel is a *display* log, so matching the §16 `_epoch` seconds convention reads more consistently. Pick one and keep it uniform across the record.
   - `fromAgent` — the **resolved** sender id (the same value `teamSend` resolves via `resolveTeamSenderId`/`resolveSenderId`, §16.4): a real agent id, an `@`-sentinel (`@system`), or `""` for a human/CLI sender.
   - `message` — the raw message text (no `[sent by …]` prefix; the prefix is a tmux-delivery concern, reconstructed at render time by the chat box from `fromAgent`).

   [^needs review] The exact field names (`ts`/`fromAgent`/`message`) are open; these three are the recommended default and mirror the `OutboxMessage` field naming (`fromAgent`, `message`) so the two records read alike. Whatever is chosen, the read path must reconstruct **field-by-field** (not by spread), exactly as `readOutbox` does, so a future field can't silently round-trip-drop (§16.4 trap).

2. **`<team>.log` — a free-form per-team interaction LOG** for lifecycle/system events: join, leave, "N members left", team create/delete. One line per event (a timestamp prefix + free-form event text, the same shape `agent.log` uses via `formatTimestamp`). This is the **audit/debug** log and is **NOT** shown in the chat box — the chat box renders only `<team>.channel.jsonl`. The lifecycle notices (§16.4.1/§16.4.2) write a line here on their existing emit paths (`fireJoinNotice`, `emitPerAgentLeaveNotice`, `emitCoalescedLeaveNotice`, `teamRemove`, and `teamCreate`/`teamDelete` in `src/ib-commands.ts`).

   **Negative constraint (explicit):** the chat box **NEVER** reads or interleaves `<team>.log`. It calls `readChannel()` (the `.channel.jsonl`) **only** and ignores the `.log` entirely. The design deliberately separates **messages** (`<team>.channel.jsonl`, shown in the chat box) from **lifecycle/system notices** (`<team>.log`, audit only); do **not** merge the two for a "richer" combined view. A team's join/leave/create/delete events live in the `.log` for post-mortem and `ib state`-style debugging, never in the chat history the chat box tails. [^callout]

**Where the channel write happens.** The `<team>.channel.jsonl` append happens on the **`ib send @<team>` fan-out path — once per team send, not once per recipient.** Concretely, in `teamSend` (`src/ib-commands.ts`, §16.4): after the recipient set is resolved and the message is about to be (or has been) fanned out, append **one** channel record `{ ts, fromAgent: senderId, message }`. Place the append so it records the message **regardless of per-recipient delivery success** (the channel is the *room's* history; a delivery failure to one member does not mean the message wasn't "said"). It must **not** be inside the `for (const recipient of recipients)` loop — that would write N duplicate lines. It should also fire for an **empty-recipient** team send (self-only or zero-survivor) **only if** the team actually exists and the human/agent meant to post to the room — [^needs review] recommended default: **append when the team exists and the message is non-empty, even if the recipient set is empty after sender-exclusion**, so a sender talking to a room they're the sole member of still sees their own line in the channel history. Flagged because the alternative (only append when ≥1 recipient) is also reasonable; the empty-recipient send currently returns `teamOk("no recipients in @<team>")` (§16.4), and the channel should reflect that the message was posted to the room either way.

**Placement note (precise).** In `teamSend` (`src/ib-commands.ts`), the `appendChannelMessage` call must be placed **AFTER the team-not-found check** (`if (!pruneRes.team) return teamErr("Error: team @<name> not found")` — so a nonexistent team writes no channel record) **but BEFORE the empty-recipient early return** (`if (recipients.length === 0) return teamOk("no recipients in @<team>")`). Concretely: insert the append immediately above that early return. This ordering is what makes the recommended "append even for an empty-recipient send when the team exists" default actually fire — an append placed adjacent to the per-recipient `for` loop (which is reached only *after* the early return) would silently skip the empty-recipient case, defeating the default. The sender id must be resolved before the append, since the append records `fromAgent`: `senderId` is already resolved at the top of `teamSend` via `resolveTeamSenderId` (before the not-found check), so it is available at the placement point — pass `fromAgent: senderId` (mapping `""` → human/CLI sender, per the record shape above). Keep the existing guidance otherwise: append **once per send, NOT inside the recipient loop**, and **best-effort** (a failed append never fails the send).

The append is **best-effort** and uses the **same jsonl-append discipline as `outbox.ts`** (§4.1.1): a single-line `appendFile(JSON.stringify(record) + "\n")` after a `mkdir(teamsDir, { recursive: true })` no-message-loss safeguard; a failure to append never fails the send.

**Read / tail semantics (the chat box).** A new module (`src/team-channel.ts`, §17.6) exposes `appendChannelMessage(teamName, record)` and `readChannel(teamName, opts?)`:

- `readChannel` reads the file, splits on `\n`, skips blank/malformed lines (tolerant line-skipping, **never throws** — mirrors `readOutbox` and `readTeams`), and reconstructs each record **field-by-field**. A **missing file** returns `[]` (no channel yet → empty chat box), exactly as `readOutbox` returns `[]` for a missing queue.
- The chat box renders the **last N lines** (newest at the **bottom**, oldest scrolling off the top), scrollable like the tmux pane's scroll-back (`;`/`l` scroll, `scrollBack` from the bottom, §13). N is bounded by the rendered pane height plus a scroll-back budget (the `TmuxPaneComponent` pattern of capturing only as much as the pane will render, `src/tui/dashboard.ts`).
- **Refresh cadence (the chat box stays current — concrete mechanism, not "polls somehow").** The dashboard **re-reads the channel** (`readChannel`) on its **existing main-area refresh cadence for the selected entry** — i.e. the *same* periodic refresh/poll loop that already updates the selected agent's tmux pane and right-pane content (§13 / the `TmuxPoller`-style ~1 s cadence and the watcher refresh that drive `updateContent`/the per-tick re-render, `src/tui/dashboard.ts`). When the selected entry is a team anchor, that same tick re-invokes `readChannel(teamName)` and re-renders the chat box, so the channel updates **while** the team is selected, not only on selection change. **Do NOT** assume "refresh on selection-change only" — that would leave the chat box frozen at its first read for the entire time a team stays selected (a new `ib send @<team>` line would never appear). **Do NOT** introduce a new `fs.watch` on `<team>.channel.jsonl` unless it is trivial; the simplest correct default is exactly this: re-read on the same tick the dashboard already re-renders the selected entry's main area. (Cheap by construction: `readChannel` reads at most the pane-height + scroll-back budget worth of lines, the same bound the tmux pane uses.)
- Each line is **sender-prefixed** like the §16.4 delivery prefix but **without the tmux mechanics AND with the ` in @<team>` clause OMITTED** — the chat box already lives under the selected team's view, so the team name is the panel context and repeating it on every line is noise. The in-pane form is therefore: for an agent sender, `[sent by <repoName>/<fromAgent>]: <message>` **when the agent's repo is known** (cross-repo disambiguation — many teams span repos), falling back to `[sent by <fromAgent>]: <message>` **when the repo lookup misses** (the literal word "agent" is still dropped in both forms, matching §16.4's team-context divergence — the panel context itself establishes that the sender is an agent in this room). For a **human/CLI** sender (`fromAgent === ""`), match §16.4's human-form grammar but with the same in-pane shortening: `[sent by user <name>]: <message>` **when a `user.name` is configured**, and `[sent by user]: <message>` **when it is not** (the bare "user" form is only the no-`user.name` case, not the only case). The delivery prefix (§16.4) — used when the message is actually *typed into* a recipient's tmux pane — keeps the ` in @<team>` clause as documented above. A timestamp gutter (from `ts`) may be shown on the left. [^needs review] Whether to show the `ts` gutter and in what format (relative age vs clock time) is a cosmetic open decision; recommend a short clock time (`HH:MM`) gutter for scannability. [^needs review] The agent → repo lookup is **dashboard-driven**: the dashboard builds an `id → repoName` map from the same `Agent[]` it already passes to `onUpdate` (the watcher's per-tick pass) and assigns it to `channelPane.agentRepoById`; the chat-box renderer threads it into the per-line formatter. Because the watcher reads agents with `includeArchived: false`, **archived agents are not in the map** and their historical chat lines render with the bare-id fallback rather than `<repoName>/<id>` — accepted as the cost of avoiding an unconditional archive scan on every tick. The fallback is also what covers a cross-coordinator sender whose agent record isn't in the local watcher's view at all.

**Concurrency — no lock needed for the channel.** Appends from concurrent `teamSend` calls do **not** require a lock. A single-line `appendFile` of a sub-`PIPE_BUF` record is **atomic on POSIX** (O_APPEND), so concurrent appenders never interleave a half-written line — this is the exact rationale `outbox.ts`/§4.1.1 relies on for `enqueueOutbox`. This is **unlike `teams.json`** (§16.2), which needs `.teams.lock` because it is **read-modify-write** (a lost-update race); the channel is **append-only**, so there is nothing to lose-update. State this explicitly so no one adds a needless `.channel.lock`. The tolerant read (skip a torn final line) covers the vanishingly rare partial-write case, identical to `readOutbox`.

**Cleanup on team delete.** [^needs review] When `ib team delete @<name>` (§16.3) tears down a team, the channel files may either be removed or left as history. Recommended default: **`ib team delete` removes both `<team>.channel.jsonl` and `<team>.log`** (best-effort `unlink`, ignore-if-missing), so a deleted team leaves no orphaned files and a later `ib team create @<name>` of the same name starts with a clean channel rather than inheriting a stale predecessor's chat. Flagged because "leave them as history" is defensible (post-mortem value) — if chosen, document that re-creating a team of the same name would resurrect the old channel, which is the surprising case the recommended default avoids. `deleteTeam` (`src/teams.ts`) does the registry delete under the lock; the file cleanup belongs in the `teamDelete` command wrapper (`src/ib-commands.ts`), beside where it already calls `deleteTeam`, not in the locked registry primitive.

### 17.5 Cross-Cutting Impact (the mandated four perspectives + dashboard)

1. **General agent functionality** — **largely unaffected.** No change to how an agent is spawned, to its `meta.json` shape, or to its lifecycle. The only new behavior on a non-dashboard path is the **channel append** in `teamSend` (a best-effort `appendFile` on the existing fan-out, §17.4) and the lifecycle notices additionally writing to `<team>.log` on their existing emit paths. Team membership remains centrally stored (§16.2), so nothing here touches per-agent state.
2. **Hooks** — **unaffected.** This is a dashboard surface plus a send-path append. None of the agent-session hooks (agent-path, agent-status, permission-denied, intercept-task, session-start) or primary-Claude hooks (main-path, inject-status) change. (The session-start team-awareness injection already landed in §16.6 and is not modified here.) **Confirmed.**
3. **Watchdog** — **unaffected.** The watchdog has no team role (§16.5/§16.7.3 — it never tears down agents, never emits leave notices, and does not read the channel). Nudge timing, rate-limit recovery, and state detection are all untouched. **Confirmed.**
4. **`ib watch` / dashboard** — **this is the main impact.** New `FocusTarget "teams-tree"` and its `FOCUS_ORDER` placement (§17.1); new `Selection` kind `{ kind: "team" }` (§17.3); a new `TeamsTreeComponent` (cross-repo, team-grouped, real detected state) plus `flattenTeamsTree()` and a `TeamFlatEntry` union (§17.2); an info-panel **team mode** (team metadata, §17.3c); a main-area **channel view** (the chat box, §17.4) via a new `ChannelPaneComponent` and the **focus-aware effective-selection resolver** in `syncSelectedAgent` (§17.3); **both** trees' new **no-selection** state (symmetric, §17.1) and the **independent-selection** invariant (§17.1); the `s`-send handler's new **team-target branch** routing to `teamSend` and the `ActionCtx` focus/teams-handle extension it needs (§17.3a); and the `@`-fuzzy jump's **force-select-in-Agents** rule (§17.3). **Layout persistence:** [^needs review] does the Teams panel need its own persisted width/height in `layout.json` (`LayoutState`, `src/tui/layout.ts`)? Recommended default: **no new fields** — because the Teams panel **shares** the sidebar tree region with the Agents panel (§17.1), it shares the existing `sidebarWidth` and `heightOffsets.tree`/`heightOffsets.info`. No `teamsWidth`/`teamsHeightOffset` is added. Flagged so the implementer consciously confirms the shared-region model rather than adding a redundant persisted size. (One small consideration: the *focused-vs-resting* choice between Agents and Teams is **not** persisted — the dashboard always rests on Agents at startup, §13.6; persisting "last viewed Teams" is out of scope.)

### 17.6 Affected Files and Modules

| Module | Changes needed |
|--------|---------------|
| `src/tui/focus.ts` | Add `"teams-tree"` to the `FocusTarget` union and insert it into `FOCUS_ORDER` **between `"agent-tree"` and `"info"`** (§17.1). Do **not** add it to `COORDINATOR_FOCUS_ORDER` or `skipTargets` (§17.1). No change to `cycle()`/`setFocus()` logic beyond the new ordering entry. |
| `src/tui/selection.ts` | Add `{ kind: "team"; teamName: string }` to the `Selection` union (§17.3). |
| `src/tui/teams-tree.ts` (new) | `TeamsTreeComponent` (recommended over a mode flag, §17.1): a `TeamFlatEntry` union (`team-header` \| `team-member`), `flattenTeamsTree()` reading `listTeams()` + `readAllAgents()` + `detectAgentStates()` (real state, §17.2), `selectedIndex` + a **no-selection-aware** `selection` getter returning `{ kind: "team" }` / `{ kind: "agent" }`, `navigate` (j/k one-at-a-time) and `navigateAnchor` (shift+j/k team-to-team), member-row format with `repo/model` (compact-aware via `COMPACT_WIDTH_THRESHOLD`), empty-team anchor `(0 members)`, empty-registry placeholder, and `MAX_TREE_HEIGHT` scroll indicators reused from the agent-tree pattern. |
| `src/agents.ts` | (If `flattenTeamsTree`/`TeamFlatEntry` are co-located with the other tree helpers rather than in `teams-tree.ts`.) Otherwise unchanged — `readAllAgents`, `detectAgentStates`, `resolveAgentIcon` are reused as-is. |
| `src/tui/agent-tree.ts` | Add the **no-selection** state to `AgentTreeComponent` (a `hasSelection` flag; `selection` returns `null` when unset; `j`/`k` from no-selection → first/last; `shift+j`/`shift+k` → first/last anchor; `setFlatList` does not re-assert selection when previously unset — §17.1). `formatAgentRow` is reused by the Teams tree's member rows (extended with the `repo/model` token, or a parallel `formatTeamMemberRow` in `teams-tree.ts`). |
| `src/tui/sidebar.ts` | Render whichever tree matches the focused panel: `agent-tree` → `AgentTreeComponent`, `teams-tree` → `TeamsTreeComponent`, into the **shared** tree region (one `Agents`/`Teams` separator title chosen by focus; the two share `computeSidebarHeights` budget and the sidebar width). Hold the `TeamsTreeComponent` reference alongside `agentTree`. |
| `src/tui/info-panel.ts` | New **team mode**: a `selectedTeam` field (parallel to `isSystemCoordinatorSelected`/`selectedRepoHeader`) and a render branch showing team name, live member count, `created_by`, and creation date (`_formatTimestamp(new Date(created_epoch * 1000))`) from the `Team` record (§17.3c). |
| `src/tui/dashboard.ts` | Wire the new panel: construct `TeamsTreeComponent` and a `ChannelPaneComponent` (the main-area chat box). **Make `syncSelectedAgent` (~1146–1180) focus-aware** (§17.3, structural — not "just a branch"): introduce an **effective-selection resolver** in front of the current `this.agentTree`-only reads — focus `teams-tree` ⇒ selection from `TeamsTreeComponent`, else from `AgentTreeComponent` — then route that one `Selection`: `{ kind: "agent" }` (from **either** tree) → the existing `rightPane.agent`/`tmuxPane.agent`/`infoPanel.agent` assignments (point-to-point send); `{ kind: "team" }` → main area renders the **channel chat box** and selection-sync sets **both** `infoPanel.selectedTeam` (team mode) **and** `channelPane.teamName` (the chat box's read target), with send-target `@<team>`; `null` → the panel's no-selection placeholder (agent or Teams, §17.1/§17.3). Clear `infoPanel.selectedTeam`/`channelPane.teamName` to `null` on any non-team selection so no stale team state lingers. Route Tab/Shift+Tab through the extended `FOCUS_ORDER`. Add the channel chat-box render in the main area (tail `readChannel(channelPane.teamName)` on the **existing per-tick/`TmuxPoller` refresh cadence**, newest-at-bottom, `;`/`l` scroll, sender-prefixed lines incl. the §16.4 named human form, §17.4). |
| `src/tui/agent-actions.ts` | **Extend `ActionCtx` with focus + teams handles (additive).** `handleSend`/`handleFuzzyAgent` read selection only from `ctx.agentTree` today, and `ActionCtx` exposes neither a focused-panel handle nor the Teams-tree selection. Add to `ActionCtx`: a `focusManager` (or focused-panel) handle — needed by the team-send branch (which gates on "focused panel === `teams-tree`") and by the `@`-jump's `setFocus("agent-tree")` — and the `TeamsTreeComponent` selection (e.g. a `teamsTree` field with the `selection` getter). This is structurally satisfied already (`DashboardComponent` holds the `FocusManager` and `TeamsTreeComponent`, so it satisfies the widened `ActionCtx` structurally) — the point is to **add the `ctx` fields** so the handlers can read them, not discover the ctx is focus-blind. `handleSend`: add a **team-target branch** (focused panel `teams-tree` + `{ kind: "team" }` from `ctx`) that opens a `Send message to @<team>:` dialog and routes `onSubmit` through `teamSend` (§16.4); show no `To:` target field for team targets (§17.3a). `handleFuzzyAgent` (`@` jump): on select, `focusManager.setFocus("agent-tree")` then `selectAgent` so the jump **always** force-selects in the Agents panel and leaves no-selection (§17.3). |
| `src/tui/channel-pane.ts` (new) | `ChannelPaneComponent` — the main-area chat box. Holds a **`teamName` field** (parallel to `infoPanel.selectedTeam`), set by the dashboard's selection-sync on a team-anchor selection and cleared to `null` otherwise (§17.3c). `render(width)` reads `readChannel(teamName)` (`src/team-channel.ts`) on the dashboard's existing refresh tick (§17.4), renders the last N lines newest-at-bottom with sender-prefixed lines (agent form + §16.4 named/anonymous human form, §17.4/§17.3), supports `;`/`l` scroll-back, and renders the no-selection/empty-channel placeholder when `teamName` is `null` or the channel is empty (§17.3). May reuse the `TmuxPaneComponent` scroll/height pattern. |
| `src/team-channel.ts` (new) | The channel persistence module: `channelPath(teamName)` / `teamLogPath(teamName)` under `getCoordinatorHome()/teams/`; `appendChannelMessage(teamName, { ts, fromAgent, message })` (single-line `appendFile` after `mkdir` recursive, best-effort, **no lock** — append-only atomicity, §17.4); `readChannel(teamName)` (tolerant, field-by-field reconstruction, `[]` on missing file); `appendTeamLog(teamName, text)` (timestamped free-form line); `deleteChannelFiles(teamName)` (best-effort `unlink` of both files, used by `teamDelete`). Mirrors `outbox.ts` append/read discipline (§4.1.1). |
| `src/ib-commands.ts` (`teamSend`) | Append **one** channel record per team send via `appendChannelMessage` — outside the per-recipient loop, best-effort, recording the message regardless of per-recipient delivery success and (recommended) even for an empty-recipient send when the team exists (§17.4). |
| `src/ib-commands.ts` (notice + create/delete paths) | The lifecycle notices write a line to `<team>.log` via `appendTeamLog` on their existing emit paths (`fireJoinNotice`, `emitPerAgentLeaveNotice`, `emitCoalescedLeaveNotice`, `teamRemove`); `teamCreate`/`teamDelete` log create/delete events; `teamDelete` also calls `deleteChannelFiles` (recommended cleanup, §17.4). |
| `src/tui/layout.ts` (`LayoutState`) | **No new fields** (recommended, §17.5): the Teams panel shares `sidebarWidth` + `heightOffsets.tree`/`info` with the Agents panel. Confirm the shared-region model rather than adding `teamsWidth`/`teamsHeightOffset`. |

---

## 18. Codex CLI as Alternative Agent Model

This section summarizes the design landed in Phases 0–4 + 6 + 7 of `SPEC-CODEX-MODEL.md` (the design source-of-truth). Phase 5 is partially implemented: retry-exhaustion and model-capacity API errors are detected from terminal captures (§18.9); compaction and other API-error patterns remain deferred. Everything below is implemented and merged unless explicitly flagged otherwise.

### 18.1 Goal

itsybitsy can launch an agent under either Anthropic's `claude` CLI or OpenAI's `codex` CLI (v0.135.0). The CLI is selected per-agent via a **`<cli>:<model>`** model string (e.g. `claude:opus`, `codex:gpt-5.4-mini`) — itsybitsy parses the prefix to choose the underlying CLI, with **no inference and no hidden model→CLI guessing table**. Codex agents launch the interactive `codex` TUI inside tmux exactly the way Claude agents launch today; their permissions are enforced by a generated PreToolUse hook handler (codex has no `permissions.allow/deny` array equivalent), configured deny-by-default so the agent never shows an approval prompt and runs unattended in tmux. Non-goals: no headless/`codex exec` agent loop, no new dashboard panes, no multi-provider abstraction beyond claude|codex.

### 18.2 Authoritative Decisions

Verbatim from `SPEC-CODEX-MODEL.md` §2:

| # | Decision |
|---|---|
| D1 | **`<cli>:<model>`** is the model string. The CLI is NAMED, not inferred. `claude:` and `codex:` prefixes are **required**. Bare names (`opus`, `o3`) are **rejected** as invalid. |
| D2 | Codex agents launch **headed/interactive in tmux**, like Claude — NOT `codex exec`. Preserves `C` (open-in-Ghostty → live interactive session). |
| D3 | **Reuse the same agent-type permission lists** (`_all.md` / `_non_coordinator.md` / `<type>.md`). Translate `allow`/`deny` into a generated PreToolUse hook handler on the codex side (no `permissions.allow/deny` array equivalent in codex). |
| D4 | **Auto-deny anything not granted by a hook; never prompt.** Codex runs unattended in tmux and must never surface an approval modal. |
| D5 | **No backwards compatibility, no migration.** Existing meta.json / config files with bare names are invalid under the new format; the user fixes them by hand. |
| D6 | **Unknown CLI = hard-reject at spawn** with a clear message ("Unknown CLI '<X>' in model '<X>:<model>'; known: claude, codex"). No silent fallback. |
| D7 | Scope = SPEC + phased implementation, verified incrementally. |
| D8 | **Display the canonical `<cli>:<model>` form everywhere.** Dashboard info-panel, agent-tree column, anywhere the model is shown. Under D1/D5 all stored values are already qualified — UI renders them verbatim. |
| D9 | **Every agent-type's `.md` frontmatter may set `model:`** (qualified `<cli>:<model>` form). Applies to every type: `system-coordinator.md`, `repo-coordinator.md`, `manager.md`, `worker.md`, plus any user-defined type. Coordinators are NOT claude-only — they may be set to a codex model via their agent-type frontmatter. |

### 18.3 Model String Format

The model string is **always** `<cli>:<model>`. Bare names are rejected.

**Grammar:**

```
model-string := cli ":" model-rest
cli          := [A-Za-z][A-Za-z0-9-]*          ; alphanumeric+dash, must start with a letter
model-rest   := <everything after the FIRST ":">  ; greedy to end; preserved verbatim
```

Split on the **first** colon. The prefix is trimmed and compared case-insensitively with `KNOWN_CLIS`. The model half is preserved verbatim by the parser. LM Studio resolves its preference list at spawn.

**Module surface (`src/agent-cli.ts`):**

```ts
export type CodexBackedCli = "codex" | "fugu" | "lmstudio";
export type AgentCli = "claude" | CodexBackedCli | "agy";
export const KNOWN_CLIS: ReadonlySet<AgentCli>;
export interface ParsedModel { cli: AgentCli; model: string; }
export function parseModel(input: string): ParsedModel;     // throws on missing colon, malformed cli, or unknown cli
export function resolveCli(model: string): AgentCli;        // thin wrapper over parseModel(m).cli
```

**Validation order at spawn:**

1. `isValidModel(input)` — shell-safety syntactic check (regex widened to allow `:`).
2. `parseModel(input)` — throws on missing/wrong colon, malformed cli, or unknown cli (D6 hard-reject).
3. Branch the launch on `parseModel(input).cli`. Pass the model half (e.g. `"opus"`) to the CLI flag, resolving LM Studio preferences as described below.

`meta.json` stores the qualified model (e.g. `"claude:opus"`). For an LM Studio list it stores `lmstudio:<chosen-id>`. `parseModel(meta.model).cli` is computed on demand wherever the discriminator is needed.

**LM Studio.** `lmstudio:<model-id>` uses Codex, including its coordinator launch paths (§12). It accepts the exact LM Studio ID, including publisher-prefixed IDs such as `openai/gpt-oss-20b` and custom aliases. Spawn and resume pass that ID and select an inline Codex Responses provider at `http://127.0.0.1:1234/v1` with authentication disabled. Manage the server and model in LM Studio. Provider settings travel in the launch arguments, and Codex reports inference errors from the local endpoint.

An agent type can specify ordered preferences with `model: lmstudio:model1,model2,model3`. Commas separate IDs, spaces around list entries are ignored, and each entry must be nonblank. New agent creation queries `GET /v1/models` once with a two-second timeout and chooses the first configured ID present in the response, matching case exactly. If the list cannot be read or none of the requested IDs are advertised, creation returns exit code 1 before preparing the launch. LM Studio lists downloaded models when Just-in-Time loading is enabled and loaded models when it is disabled.

`ib watch` fetches `GET /api/v1/models` on the same loopback server at startup and schedules the next fetch one minute after each result. A valid model list, including an empty list, lights the header indicator green. HTTP errors, invalid responses, and timeouts light it red. The direct request times out after two seconds. Quitting the dashboard cancels polling and any in-flight check.

The model list also supplies `loaded_instances[].config.context_length` keyed by the exact loaded model ID. At spawn and resume, ItsyBitsy passes the detected value as Codex's `model_context_window` override, subject to Codex's model catalog limit. For example, Codex 0.165 uses a 272,000-token maximum for model IDs missing from its catalog. An open dashboard shares its running or most recent poll with its launches, including empty or unavailable results. A standalone CLI queries the same endpoint on demand. If the API supplies no loaded context for that ID, Codex uses its own configuration. An already-running session keeps the window it opened with.

**Reasoning effort (codex side).** The resolved effort level (§2 item 3) is threaded to Codex as an inline `-c model_reasoning_effort="<level>"` override. itsybitsy maps `low` to `low`, `medium` to `medium`, and `high`, `xhigh`, and `max` to `high`. `meta.json` stores the raw itsybitsy level, and `buildCodexLaunchArgs` re-applies the mapping on resume. LM Studio resume also passes the exact model ID saved in metadata so local inference uses the selected model when Codex has another default.

### 18.4 Permission Model (Codex side)

Codex has no `permissions.allow/deny` array, no `--allowedTools` / `--disallowedTools` CLI flags. itsybitsy expresses the same agent-type allow/deny lists as a generated PreToolUse hook handler dispatched from `src/index.ts`. The kernel-enabled Codex launch line is:

```
codex -m <MODEL> -a never -s danger-full-access \
      --dangerously-bypass-hook-trust \
      -c 'hooks.PreToolUse=[{matcher=".*",hooks=[{type="command",command="<abs ib> hooks codex-pre-tool-use <agentId>",timeout=30}]}]' \
      -c 'hooks.SessionStart=[{matcher=".*",hooks=[{type="command",command="<abs ib> hooks codex-session-start <agentId>",timeout=30,additionalContextLimit=0}]}]' \
      -c 'hooks.UserPromptSubmit=[{matcher=".*",hooks=[{type="command",command="<abs ib> hooks codex-user-prompt-submit <agentId>",timeout=30}]}]' \
      -c 'hooks.Stop=[{matcher=".*",hooks=[{type="command",command="<abs ib> hooks codex-stop <agentId>",timeout=30}]}]' \
      "<prompt>"
```

Where `<MODEL>` is the model half of the parsed `<cli>:<model>`, `<abs ib>` is the absolute path to the `ib` binary resolved at spawn time, and `<agentId>` is the itsybitsy agent id.

At spawn and resume, Codex/Fugu always use `-a never`, so native approval UI is never part of the agent workflow. Enabled kernel mode pairs it with `-s danger-full-access` inside the itsybitsy `sandbox-exec` and proxy wrapper. Explicit false omits that wrapper, proxy, and collector and keeps Codex's own sandbox through a native permission profile, with no `-s` (this supersedes the earlier explicit `-s workspace-write`). Generated hook flags and `--dangerously-bypass-hook-trust` remain present in both modes; the hook decides every tool allow/deny and defaults to deny. Enabled builders reject incomplete wrappers.

| Resolved itsybitsy kernel policy | Native CLI protection flags |
|---|---|
| Enabled | Codex/Fugu: `-a never -s danger-full-access`; agy: `--dangerously-skip-permissions --mode=accept-edits`; Claude: `--dangerously-skip-permissions`. All run inside Seatbelt and keep their hooks. |
| Disabled | Codex/Fugu: `-a never` plus the `itsybitsy_agent` permission-profile `-c` flags below, with no `-s` and no `sandbox_workspace_write.*`; agy: `--dangerously-skip-permissions --mode=accept-edits`; Claude emits neither `--dangerously-skip-permissions` nor `--permission-mode`. Hooks explicitly allow/deny before native permission resolution, so no CLI uses native user tool prompts. |

**Disabled-mode Codex permission profile (2026-10-28).** Spawn and resume replace `-c sandbox_workspace_write.network_access=true` with:

```
-c 'default_permissions="itsybitsy_agent"'
-c 'permissions.itsybitsy_agent.extends=":workspace"'
-c 'permissions.itsybitsy_agent.network.enabled=true'
-c 'permissions.itsybitsy_agent.filesystem={"<gitDir>"="write","<commonDir>/objects"="write","<commonDir>/refs"="write","<commonDir>/logs"="write"}'
```

- **Why it exists.** Codex keeps the resolved `gitdir:` target of the worktree's `.git` pointer read-only, and on macOS also carves it out of the broader `--add-dir <commonDir>` root. That per-worktree Git admin dir holds `index.lock`, `logs/HEAD` and `COMMIT_EDITMSG`, so under `-s workspace-write` `git add`/`git commit` failed. An entry for that exact path lifts the protection.
- **Where the paths come from.** `<gitDir>` is `git rev-parse --git-dir` and `<commonDir>` is `git rev-parse --git-common-dir`. Both run in the worktree, and the results are canonicalized. The admin dir's name is Git's own and is never derived from the agent id. A `--git-dir` failure refuses the launch. The paths live in one TOML inline-table value because Codex splits `-c` keys on every `.`.
- **What it does not change.** The `--add-dir` grants (coordinator home, `~/Library/Caches`, `<commonDir>`, parent `.itsybitsy`/`.claude`) are unchanged. `--add-dir <commonDir>` already grants the whole common Git dir, including `hooks/` and `config`, and the profile does not narrow it. The `objects`/`refs`/`logs` entries are redundant with it, so only the `<gitDir>` entry adds access. `:workspace` has no network, so `network.enabled=true` restores the old unrestricted network.
- **Why no `-s`.** Any `-s` makes Codex ignore `default_permissions`, and a selected profile ignores `sandbox_workspace_write.*`.
- **No fallback and no config writes.** A disabled launch without the Git dirs is refused rather than falling back to `-s workspace-write` or `danger-full-access`. No Codex config file is written.
- **Resume** re-passes the identical flags. Per the codex 0.165.0 source, a resume request that carries these permission keys suppresses the session's saved permissions. So resume uses this profile both for sessions spawned under it and for sessions spawned before it with `-s workspace-write`.
- **Status.** Verified against the codex 0.165.0 source and by tests. **Live checks have NOT passed yet** (see `docs/SANDBOX-ROLLOUT.md`).

**Path forwarding (2026-10-30).** Disabled Codex/Fugu spawn merges translated `resolvedPathsConfig` into the same filesystem map; resume translates frozen `meta.paths`. Exact and plain trailing `/**` allow entries become direct roots; other allow globs expand only to existing authorized matches at launch/resume, with no enclosing-directory broadening. New matches require the next launch/resume. Read stays read, write permits both, equal-path write wins, and denies cannot be reopened by explicit Git grants. Existing runtime roots, native protected children, hooks, approval flags, and network grants remain. Unsafe or unrepresentable entries refuse launch instead of widening permissions. Enabled mode does not translate native grants. The native baseline remains broader than hook policy, and this forwarding has not passed live sandbox enforcement checks. See the path-forwarding addendum in SPEC-CODEX-MODEL.md for limitations.

Details and residual risks: SPEC-CODEX-MODEL.md, permission-profile addendum.

**Key constraints (the gritty ones):**

- `-a never` is "never PROMPT", not "deny everything by default." Without the PreToolUse hook a tool call would be ALLOWED (subject to sandbox). The hook returning deny-by-default is what makes D4 (auto-deny-anything-not-granted) true.
- In enabled mode, Codex's own sandbox is off (`-s danger-full-access`), so the itsybitsy Seatbelt profile provides the coarse OS walls plus the network deny/allowlist and the PreToolUse hook supplies fine-grained tool/path isolation. In disabled mode, the `itsybitsy_agent` profile (`:workspace` plus the Git admin dir) is Codex's process boundary, while the same hook still enforces agent-type permissions and finer path rules. Codex's sandbox remains broader than the shared path table on macOS (for example `/private/tmp`, `$TMPDIR`, every `--add-dir` root including the whole common Git dir, and, under the legacy `workspace-write`, `~/.codex/memories`), so it must not be described as equivalent to the hook policy.
- `--dangerously-bypass-hook-trust` is **mandatory on every spawn** because codex hashes every hook command and the inline-`-c` payload's hash changes per spawn (the `<agentId>` interpolates into it). Without the bypass, a regenerated hook is silently skipped — a permission-bypass disaster. User-approved bypass per D4.
- The launch line is built by `buildCodexLaunchArgs()` in `src/codex-config.ts`, which reads the SAME merged allow/deny lists used for Claude (`_all.md` + `_non_coordinator.md` + `<type>.md`) via `loadMergedAgentTypePermissions()`.
- ItsyBitsy registers hooks through inline `-c` flags. Codex manages the trust entry in its user config when the watchdog accepts the folder prompt (§18.8).

### 18.5 Hook Architecture (Codex side)

The shared dispatcher routes these four events for Codex agents:

| Hook | Subcommand | Handler | Purpose |
|---|---|---|---|
| **PreToolUse** | `ib hooks codex-pre-tool-use <agentId>` | `src/hooks/codex-pre-tool-use.ts` | Allow/deny + path-isolation for `Bash` AND `apply_patch`. Default: deny. |
| **SessionStart** | `ib hooks codex-session-start <agentId>` | `src/hooks/codex-session-start.ts` | Writes `state: "running"` to `meta.json`; captures `meta.codex_session_id` on first firing (defensive snake_case/camelCase read); returns the agent's role text as `additionalContext` (§18.6). |
| **UserPromptSubmit** | `ib hooks codex-user-prompt-submit <agentId>` | `src/hooks/codex-user-prompt-submit.ts` | Writes `state: "running"` when a prompt is submitted (a human typing in the pane, or `ib send`), except for `stopped` — the same rule as Claude's (§6.6). This is codex's only turn-start state write after SessionStart, and it ends a manager's `ib ack` (§8.5.2). Prints `{}` (codex parses this event's output as JSON). Running codex agents pick it up only after a respawn (codex has no hook hot-reload). |
| **Stop** | `ib hooks codex-stop <agentId>` | `src/hooks/codex-stop.ts` | Writes `state: "waiting"` / `"complete"` to `meta.json` (deterministic state — no tmux scraping). |

The system coordinator routes these events through `src/hooks/system-codex.ts`. Its `Interrupt` hook reuses the `Stop` dispatcher. The Telegram bridge reads the turn state these hooks record (§4.7).

**Dispatcher pattern (`src/hooks/codex-dispatcher.ts`):** the shared dispatcher catches handler failures and emits an event-specific fallback. Codex's documented hook failure mode is **FAIL-OPEN** (a hook that crashes, emits malformed JSON, or returns an unsupported `permissionDecision` is marked failed and the tool call PROCEEDS per `developers.openai.com/codex/hooks`). The policy hooks use the dispatcher as a defense:

- Validates the agent ID and catches import and handler errors.
- Emits a deny payload for PreToolUse and blocks a guarded coordinator prompt on failure. Other events return valid no-op JSON. A guarded hook that cannot write its response uses Codex's blocking exit status.
- Supports `--dry-run` for the spawn-time precheck (§18.6 / §18.7). A failed dry run exits with status 1.

**PreToolUse JSON contract:**

- **Deny:** `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"<reason>"}}` (always include the reason — omitting it triggers a separate codex error path).
- **Allow:** `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","updatedInput":<echo of original tool_input>}}` — standalone `permissionDecision: "allow"` is rejected by codex as "unsupported permissionDecision:allow" and FAIL-OPENs (Phase 2 spike B1). The echo-back-original-input pattern is a documented no-op rewrite, verified working.
- **Default (no match):** deny.

**apply_patch handling:** PreToolUse fires for both `Bash` and `apply_patch` on v0.135.0. Permission denies are evaluated before allow or path checks. For `apply_patch`, a deny matching the raw `apply_patch` name or either `Write`/`Edit` alias blocks the call. Otherwise an allow for the raw name or either alias grants the tool category; the handler then parses every `*** Add File:`, `*** Update File:`, and `*** Delete File:` target and checks each as a write through the shared path resolver. Any denied target rejects the entire patch. The mandatory default Write/Edit floor therefore continues to admit normal agent patches, subject to path enforcement, while an authored deny can forbid them without changing Codex sandbox flags.

### 18.6 Spawn Path

`newAgent()` in `src/ib-commands.ts` branches on `parseModel(model).cli`:

Codex and Fugu require an isolated worktree. `--no-worktree` is rejected before
agent-directory, worktree, or tmux allocation, rather than entering a launch
path whose generated files and hook prechecks were skipped.

- **claude path:** unchanged (byte-snapshot-guarded at `tests/fixtures/claude-start-sh-baseline.sh` — any drift fails CI).
- **codex path:** generates a codex-shaped `start.sh` via `buildCodexStartContent()` in `src/codex-spawn.ts`. The codex branch:
  1. Skips `<worktree>/.claude/settings.local.json` entirely (codex doesn't read it).
  2. Appends `.codex/` to `<worktree>/.gitignore` via `appendCodexGitignoreEntry()` (idempotent; respects `!.codex/` negation) to cover any incidental files codex itself drops.
  3. Puts **no role text on the launch line**. The codex SessionStart hook (`ib hooks codex-session-start`, `src/hooks/codex-session-start.ts`) returns the role instructions as `hookSpecificOutput.additionalContext`, the same way the Claude session-start hook does. The text is `buildAgentRoleBody()` for the agent's frozen `meta.json` and worktree: the session-start template (the `<itsybitsy>` wrapper stripped via `stripItsybitsyWrapper()`) plus the skills catalogue. Codex (verified against the 0.154.0 source) runs SessionStart on startup, resume, `/clear` and after every compaction (`source` = `startup` / `resume` / `clear` / `compact`; our matcher is `.*`) and records the text as a developer message before that turn's user input, so the agent has it before its first turn and again after each compaction (compaction drops the old copy). Codex cuts `additionalContext` above 2,500 estimated tokens (bytes ÷ 4) down to a preview plus a file path; the SessionStart registration sets `additionalContextLimit=0` so the whole role text reaches the model. Hook stdout has no size cap. **Nothing is written into the worktree**: an earlier design wrote a generated `<worktree>/AGENTS.md`, which clobbered a repo-tracked `AGENTS.md` (codex reads one `AGENTS.md` per directory).
  4. Runs a spawn-time precheck: invokes `ib hooks codex-pre-tool-use --dry-run <agentId>` and the SessionStart + Stop counterparts before launching codex. If any dispatcher fails to resolve (binary missing, module-import crash), the spawn fails cleanly — closing the out-of-process fail-open hole.
  5. Generates `start.sh` launching the §18.4 canonical line in tmux. Same `setsid … &` + `wait` + `exit-check` skeleton as the claude path; same SIGHUP-ignore insulation. PID capture goes through the `ib write-pid` subcommand (§18.11), not an inline `bun -e` snippet.

**Instruction files (all CLIs).** itsybitsy copies no instruction file into any agent's instructions. Each CLI reads the project and user-wide files itself:

| CLI | Project instructions (read natively) | User-wide instructions (read natively) | itsybitsy's role text |
|---|---|---|---|
| claude | `AGENTS.md` (Claude Code 2.1.277+, when the project has no `CLAUDE.md` / `.claude/CLAUDE.md` / `CLAUDE.local.md` in the working directory or above it), else `CLAUDE.md` | `~/.claude/CLAUDE.md` | SessionStart hook injection |
| codex / fugu | `AGENTS.md` (`AGENTS.override.md` wins in the same directory); not `CLAUDE.md` by default (only if listed in `project_doc_fallback_filenames`) | `~/.codex/AGENTS.md` | SessionStart hook injection |
| agy | `AGENTS.md` / `GEMINI.md`, plus always-on workspace rules under `.agents/rules/`; not `CLAUDE.md` | `~/.gemini/GEMINI.md` | `.agents/rules/itsybitsy-agent.md` (§19.3) |

So a repo keeps its instructions in `AGENTS.md`. itsybitsy does not check for it: an agent in a repo that has only `CLAUDE.md` starts without the project instructions under codex and agy. For one user-wide file, keep `~/.claude/CLAUDE.md` as the real file (Claude Code has no user-level `AGENTS.md`, and its Edit/Write tools refuse to write through a symlink) and symlink the others to it: `~/.codex/AGENTS.md -> ~/.claude/CLAUDE.md` and `~/.gemini/GEMINI.md -> ~/.claude/CLAUDE.md` (make sure no `~/.codex/AGENTS.override.md` exists, since codex reads it instead). Under the kernel sandbox the CLI process must read both the link and its target: the embedded `_all.md` floor grants read on `~/.claude` and `~/.codex` to every agent, and agy gets `~/.gemini` as its runtime state root (§6.1), so no profile change is needed.

`resolveIbBinaryPath()` resolves the absolute `ib` path with a `Bun.which("ib") → process.execPath` fallback chain (eliminates PATH dependency in codex's spawn environment). `isCodexSafeBinaryPath()` rejects paths containing `'`, `"`, `\`, or control characters — a belt-and-suspenders defense against TOML-in-shell quoting bugs, called both in `buildCodexLaunchArgs()` AND in the upstream `newAgent()` precheck.

Repo coordinators use the shared-checkout Codex path in §12.2.3. The system coordinator has its own Codex launcher and hook context (§12.1.2).

### 18.7 Resume Path

`resumeAgent()` in `src/ib-commands.ts` branches on `parseModel(meta.model).cli`:

For Codex-backed sessions, a `worktree: false` record is supported for a repo
coordinator launched with `codex:` or `lmstudio:`. Resume and rehire reject
unsupported combinations before changing files or shared state.

- **claude path:** unchanged (byte-snapshot-guarded at `tests/fixtures/claude-resume-sh-baseline.sh`).
- **codex path:** validates that `meta.codex_session_id` is present (populated by the SessionStart hook on first spawn); runs the same spawn-time dispatcher precheck as `newAgent()`; generates a codex-shaped `resume.sh` via `buildCodexResumeContent()` in `src/codex-spawn.ts`. The resume script invokes `codex resume "<UUID>"` with generated inline hook flags, `--dangerously-bypass-hook-trust`, and `-a never` in both modes. Frozen enabled policy selects `-s danger-full-access` inside Seatbelt and the proxy. Frozen false omits the itsybitsy wrapper and `-s`, and re-passes the same `itsybitsy_agent` permission-profile flags as spawn (§18.4), with the worktree's Git dirs re-resolved by the shared resolver. Per the codex 0.165.0 source, those flags make the resume request carry a permission override, so Codex does not restore the session's saved permissions. This applies equally to sessions spawned before the profile existed (`-s workspace-write`, no saved profile id). Not yet confirmed live. Same SIGHUP-ignore insulation, same `ib write-pid` PID capture.
- **codex role instructions on resume:** the SessionStart hook runs with `source: "resume"` and adds the role text built from the current frozen meta (so `ib sandbox refresh` policy changes are included) before the first resumed turn. Copies from earlier in the session stay in the resumed history until the next compaction drops them.
- **Agents spawned before this change:** there is no migration code. Retire pre-change codex/fugu and agy agents and start fresh ones with `ib new-agent`; do not resume or rehire them.

Path policy remains frozen on resume: type edits take effect only after `ib sandbox refresh` or a new agent. Disabled Codex/Fugu resume re-expands the frozen glob entries against the current filesystem; it does not reload paths from type files.

### 18.8 Watchdog (Codex side)

`runPerAgentWatchdog` selects recovery and startup prompt handling using `metadataCliOrClaude(meta.model)`. An absent, bare or unparseable model uses the Claude behavior.

- **`handleRateLimited`** — uses claude's `usage limit reached` / `/upgrade` UI strings and the claude-specific bare-Enter bypass. Skipped for codex agents.
- **`handleApiError`** — uses claude's API error UI signature. Skipped for codex agents.
- **Folder trust** — when a Codex or Fugu pane shows “Trust and continue” selected, the watchdog rechecks the visible menu and sends Enter. Codex persists trust for the displayed scope, which can be the main repository root. Previously accepted messages wait until the folder menu closes. Tool permissions use the launch policy and hooks.

The providers share the following watchdog infrastructure.

- Per-agent outbox delivery (`drainOutbox` + `runSessionExclusive` mutex). A blank or unreadable Codex pane also leaves accepted messages queued for a later drain. In all three cases, an inline watchdog producer still awaiting acceptance of a new Gemini-related notice gets a decline and its new record is removed (§4, message delivery queue).
- `fs.watch`-driven drain coalescing.
- Idle/nudge timing (the nudge text itself is claude-tuned but is short and harmless on codex; refining it is part of the future watchdog Phase 6 work on the codex side).
- Notifications (manager / spawner / coordinator routing through the `@`-sentinel namespace).

### 18.9 State Detection (Codex side)

The deterministic half landed in Phase 3: codex agents reach the canonical `MetaState` (`running` / `waiting` / `complete`) via the SessionStart and Stop hooks writing `state` to `meta.json` through `writeAgentState()`. `detectAgentStates()` reads `state` from meta.json with the same precedence as for claude agents.

Codex transient overrides use the existing watchdog terminal capture even when no hook fires: the observed `■ exceeded retry limit, last status: 429 Too Many Requests` and `■ Selected model is at capacity. Please try a different model.` banners resolve to `api_error`. The usage-limit upsell and the weekly quota footer allow normal operation on usage credits. Both error patterns require a Codex status footer and are matched in the last 15 logical lines after stripping ANSI and trailing blank padding; newer prompts, assistant/tool output, errors, activity markers, or completion/waiting sentinels clear the match. The same detector feeds live state reads, the existing `tmux_api_error` cache used by the dashboard, and the snapshot parser. Codex/Fugu recovery remains disabled: this change only detects the error, with no additional polling, hooks, or metadata fields. Compaction and other Codex API-error patterns remain deferred pending captured evidence (SPEC-CODEX-MODEL.md §5.6).

### 18.10 meta.json Additions

One new optional field on `AgentMeta` (`src/agents.ts:49`):

```ts
codex_session_id?: string;  // populated on first codex SessionStart hook firing; used by codex resume
```

The existing `session_id` (the spawn-generated UUID) is retained for claude. `codex_session_id` is independent — codex has its own rollout-id model. Defensively read both `session_id` AND `sessionId` from hook payloads in case a future codex version renames the field (Risk 7).

`model` stays the discriminator. No `cli` field is added — `parseModel(meta.model).cli` is computed on demand.

### 18.11 `ib write-pid` subcommand

A small mutate-meta-from-shell helper introduced in Phase 4 review HIGH 2 (commit `85588fd`). Both claude `start.sh` + `resume.sh` AND codex `start.sh` + `resume.sh` write the launched CLI process's PID into `meta.json` via:

```
ib write-pid <agent-id> <pid>
```

The launcher lookup binds the ID to its registered repo and launch cwd. It accepts a dotted ID for a shared-checkout repo coordinator during PID bootstrap and subsequent caller lookup. The subcommand routes through `mutateAgentMeta()` in `src/agents.ts` so concurrent meta.json writers (the PID write, racing with a SessionStart-driven `codex_session_id` capture, or any other hook-driven mutation) can't clobber each other. Previously the spawn scripts used an inline `bun -e` snippet to merge a PID into the meta file, which had a lost-update race when a SessionStart hook fired before the PID write completed.

### 18.12 Cross-Cutting Impact (Four-Perspective Checklist)

Per the mandated `AGENTS.md` Cross-Cutting Review Checklist:

1. **General agent functionality** — **affected.** New spawn (§18.6) and resume (§18.7) paths branch on a new CLI discriminator derived from `meta.model`. Codex agents skip the claude-side `settings.local.json` write entirely and instead get their role instructions from the codex SessionStart hook's `additionalContext`, as Claude does (nothing written into the worktree) + a `.codex/` gitignore entry. One new optional meta field (`codex_session_id`, §18.10). One new mutate-meta-from-shell subcommand (`ib write-pid`, §18.11) used by spawn scripts of BOTH CLIs.
2. **Hooks** — **affected.** Codex agents register PreToolUse, SessionStart, UserPromptSubmit, and Stop through inline `-c` flags at launch. System coordinators also register `Interrupt`. All use the shared dispatcher with `--dry-run` support (§18.5). Codex handles folder trust separately (§18.8).
3. **Watchdog** — **affected.** Claude and Codex use provider-specific startup prompt handling (§18.8). Codex and Fugu defer outbox delivery at the folder menu. Providers share the queue, `fs.watch` coalescing, `runSessionExclusive` mutex, nudge timing and notification routing.
4. **`ib watch` / dashboard** — **largely unaffected.** Info-panel and agent-tree render `meta.model` verbatim (D8), so `codex:<model>` displays correctly with no special split required. No new modes, no new panels, no new layout fields. (State detection in the dashboard for codex's override states is deferred — §18.9.)

### 18.13 Open Risks

Open items from `SPEC-CODEX-MODEL.md` §7 that have NOT been closed by the implementation:

| # | Risk |
|---|------|
| 3 | **Hash-pinned trust + mandatory `--dangerously-bypass-hook-trust`.** Codified per-spawn in `buildCodexLaunchArgs()`. User-accepted bypass per D4. Scope of the flag beyond hook-trust is not empirically tested; revisit if codex's release notes change its semantics. |
| 4 | **No hot-reload.** Codex config/hook edits require a fresh session. Mutating an agent's permissions mid-session means killing+respawning, not editing. |
| 5 | **`SubagentStart` is documented but not battle-tested** (issues #14754/#18888). If/when itsybitsy needs to gate codex sub-agent spawning, verify it fires reliably before relying on it. |
| 6 | **State-detection brittleness.** Hook-driven deterministic state is preferred; tmux overrides (§18.9) are a thin supplement deferred to Phase 5. |
| 7 | **Codex version drift.** All facts pinned to v0.135.0; flags/contracts may change. Defensively read hook-payload fields (`session_id` AND `sessionId`) to survive snake_case → camelCase renames. Stamping `codex --version` into `meta.json` at spawn time is a future enhancement. |
| 9 | **No `--allowedTools` / `--disallowedTools` / `permissions.allow/deny`.** The inline-`-c` PreToolUse handler is the only path. Architecturally fine, but more code than Claude needs. |
| 11 | **Codex hook contract is FAIL-OPEN.** Crashes, malformed JSON, standalone `permissionDecision: "allow"`, and unsupported decisions all result in the tool call PROCEEDING. Mitigations layered: handler try/catch, dispatcher fail-open-safe wrap, absolute `<abs ib>` path resolution, spawn-time `--dry-run` precheck. Monitor hook-fail rate via PostToolUse or external telemetry to detect gating regressions in production. |
| 12 | **Codex model availability is account/server-defined.** `ib` validates only the `<cli>:<model>` selector syntax and passes the model half through to the Codex CLI. `ib list-models` is a discovery list of common selectors, not a spawn-time allow-list. If a ChatGPT-plan or API-key account cannot access a requested model, Codex reports the server-side error in the TUI after the first prompt. |
| 14 | **Inline-`-c` TOML-in-shell path safety.** `<abs ib>` is interpolated into a TOML string literal inside a shell single-quoted argument. `isCodexSafeBinaryPath()` rejects paths containing `'`, `"`, `\`, or control characters. itsybitsy's default install paths are safe; this guards against user-customized installs. |

### 18.14 Affected Files and Modules

Grep-able file list for the codex implementation:

| File | Role |
|------|------|
| `src/agent-cli.ts` | `AgentCli` type, `KNOWN_CLIS` set, `parseModel()`, `resolveCli()`, `isCodexModel()` — the model-string parser. |
| `src/codex-config.ts` | `buildCodexLaunchArgs()` (inline-`-c` flag array builder), `isCodexSafeBinaryPath()`, `renderCodexHookFlagPayload()` (sets `additionalContextLimit=0` on SessionStart), `loadMergedAgentTypePermissions()`, `buildCodexDenyOutput()`, `buildCodexAllowOutput()`. |
| `src/codex-spawn.ts` | `buildCodexStartContent()`, `buildCodexResumeContent()`, `appendCodexGitignoreEntry()`, `resolveIbBinaryPath()`. |
| `src/agent-instructions-shared.ts` | `buildAgentRoleBody()` (the role text for codex and agy: wrapper-stripped session-start template plus skills catalogue; the codex SessionStart hook and `buildAgyRulesFile()` both use it), `stripItsybitsyWrapper()`, `buildSkillsSection()`. |
| `src/hooks/codex-pre-tool-use.ts` | PreToolUse handler — allow/deny + path-isolation for Bash AND apply_patch. |
| `src/hooks/codex-session-start.ts` | SessionStart handler — writes `state: "running"`, captures `codex_session_id`, and returns the role text as `additionalContext`. |
| `src/hooks/codex-stop.ts` | Stop handler — writes `state: "waiting"` / `"complete"`. |
| `src/hooks/codex-dispatcher.ts` | Fail-open-safe wrapper around all three handlers; supports `--dry-run`. |
| `src/ib-commands.ts` | `newAgent()` + `resumeAgent()` codex branches (calls `buildCodexStartContent` / `buildCodexResumeContent`); rejects `codex` for `--coordinator`. |
| `src/watchdog.ts` | `metadataCliOrClaude(meta.model)` gate on `handleRateLimited`, `handleApiError`, permission auto-accept. |
| `src/codex-live-usage.ts` | `fetchCodexLiveUsage()`: the `codex app-server` `account/rateLimits/read` probe behind the `ib watch` codex usage segment (§6.6.3). Not used by agents or the watchdog. |
| `src/index.ts` | Routes for `hooks codex-pre-tool-use` / `hooks codex-session-start` / `hooks codex-stop` (all via `codex-dispatcher.ts`); `write-pid` subcommand. |
| `src/agents.ts` | `codex_session_id?: string` on `AgentMeta`; `mutateAgentMeta()` helper used by `ib write-pid`. |
| `tests/fixtures/claude-start-sh-baseline.sh` | Byte-snapshot regression guard — claude spawn script must remain unchanged. |
| `tests/fixtures/claude-resume-sh-baseline.sh` | Byte-snapshot regression guard — claude resume script must remain unchanged. |

### 18.15 Reference: SPEC-CODEX-MODEL.md

The design source-of-truth for codex CLI support is **`SPEC-CODEX-MODEL.md`** in the repo root. It carries the full evidence trail (Phase 2 spike findings, reviewer feedback fold-ins, per-phase commit history) that this §18 summarizes. Future codex SPEC changes update `SPEC-CODEX-MODEL.md` first, then this §18 summary follows. The supporting research docs (`SETTINGS-HOOKS-RESEARCH.md`, `MODEL-NAME-FORMAT-PROPOSAL.md`, `CODEX-CLI-NOTES.md`) referenced from `SPEC-CODEX-MODEL.md` are evidence-only and not summarized here.

---

## 19. Antigravity CLI (`agy`) as Alternative Agent Model

This section summarizes the design landed in Phases 1–3 of **`SPEC-ANTIGRAVITY-CLI.md`** (the design source-of-truth; all facts pinned to `agy` 1.1.23 on macOS with Google OAuth sign-in), plus the later shared `paths:` integration. Evidence lives in `ANTIGRAVITY-CLI-NOTES.md` §17. Everything below is implemented on the integration branch unless flagged otherwise.

### 19.1 Goal

itsybitsy can launch an agent under Google's Antigravity CLI (`agy`) in addition to `claude` and `codex`. Selection is per-agent via the same **`<cli>:<model>`** model string — e.g. `agy:gemini-3.7-flash-low`, `agy:claude-sonnet-4-6`. The slug is the first column of `agy models`, passed verbatim to `--model`. `agy` agents launch the **interactive `agy` TUI inside tmux**, exactly like `claude`/`codex`. Permissions and the shared deny-by-default `paths:` policy are enforced by a generated, fail-closed PreToolUse hook; role instructions are delivered through an always-on rule file in the worktree. Agy always launches with `--dangerously-skip-permissions --mode=accept-edits`, so hook allow/deny decisions never become native user prompts. With kernel sandboxing enabled, it also runs inside the shared `sandbox-exec` + proxy wrapper at spawn and resume. Disabled mode omits only that itsybitsy wrapper, proxy, and collector, restoring the pre-sandbox agy launch behavior. The whole `~/.gemini` state directory is added as an agy-only runtime root, excluded from the claude/codex/fugu tables. The frozen toggle controls wrapping; agy supports both modes. Auth is the user's job (one browser sign-in; credentials in the macOS keyring, not under `~/.gemini`). Non-goals (v1): no headless `-p` loop, no `agy` custom agents (`--agent`), no coordinators under `agy`, no new dashboard panes.

### 19.2 Authoritative Decisions

Verbatim summary of `SPEC-ANTIGRAVITY-CLI.md` §2:

| # | Decision |
|---|---|
| D1 | Selector is `agy:<slug>`; the slug is passed verbatim to `--model`. `--effort <low\|medium\|high>` is passed only when the slug does NOT already end in `-low`/`-medium`/`-high` (Gemini slugs encode effort). `xhigh`/`max` map to `high` (`mapEffortForAgy`). The reserved slug `agy:default` launches agy with no `--model`/`--effort`, so agy uses its own configured default model. |
| D2 | Launch = `agy --dangerously-skip-permissions --mode=accept-edits --model <slug> [--effort <e>] --log-file <agentDir>/agy.log -i "<prompt>"`. Resume = same flags with `--conversation <uuid>` and no `-i` (resume does not carry `--model`, so it is re-passed). |
| D3 | The PreToolUse hook resolves `meta.paths` plus agy runtime roots (including the agy-only `~/.gemini` write root) through the shared deny-by-default table and does the fine-grained path isolation the coarse kernel walls cannot express. It is retained in both modes and is authoritative for every tool approval; a native user prompt is never a fallback. Hooks are registered in `<worktree>/.agents/hooks.json` under the named hook `itsybitsy` for `PreToolUse` (matcher `*`), `PreInvocation`, and `Stop`; each `command` = `<abs ib> hooks agy-<event> <agentId>`, timeout 30. |
| D4 | The hook contract is **FAIL-CLOSED**: crash, non-JSON, `{}`, and timeout all DENY (the opposite of codex). The dispatcher still wraps everything in try/catch, emits an explicit logged deny, and exits 0. |
| D5 | **Pre-trust the worktree before launch** — add `realpath(worktree)` to `trustedWorkspaces` in `~/.gemini/antigravity-cli/settings.json` (read-modify-write, lock-guarded) BEFORE tmux starts, remove at teardown. Without it, `-i` submits the first turn ~2s after launch, before the trust card is answered, with no hooks/rules loaded. The watchdog trust-card accept is a FALLBACK only. |
| D6 | Instructions go in `<worktree>/.agents/rules/itsybitsy-agent.md` with frontmatter `trigger: always_on`; body = session-start template (wrapper stripped) + the skills catalogue. No project or user instruction file is copied in: agy reads the repo's `AGENTS.md` / `GEMINI.md` and the user's `~/.gemini/GEMINI.md` natively (§18.6 "Instruction files"). Never `--agent`, never overwrite `AGENTS.md`. (Superseded 2026-09-23: the body used to inline the project `CLAUDE.md` and `~/.claude/CLAUDE.md`.) |
| D7 | Both generated files are appended to the worktree `.gitignore`. If either path is already **tracked**, the spawn is refused (v1). |
| D8 | Sub-agent tools (`invoke_subagent`, `define_subagent`, `manage_subagents`) are always denied ("spawn sub-agents with `ib new-agent`"). Every tool not in the translation table is denied unless an agent-type allow list names the raw `agy` tool. |
| D9 | State: `PreInvocation` → `running` + captures `agy_conversation_id`; `Stop` → `waiting`, or `complete` when the last `PLANNER_RESPONSE` carries the completion sentinel; `Stop` may return `{"decision":"continue"}` for the uncommitted-work nudge. |
| D10 | Watchdog: gate the claude-only branches on `metadataCliOrClaude`; add two `agy` answers — `Enter` on the trust card (fallback) and `0` on the survey overlay. |
| D11 | Rendering: leave `altScreenMode` alone (alt-screen; the pane shows the current agy screen). The dashboard treats the pane as screen-only for `agy` agents. |
| D12 | `meta.model` stores the raw `agy:<slug>`; UI renders it verbatim. New optional meta fields `agy_conversation_id` and `agy_version`. `claude_pid` keeps its name. |
| D13 | `~/.gemini/config/` is never written; the only global mutation is the `trustedWorkspaces` entry of D5. |

### 19.3 Launch Line and Worktree Files

The canonical spawn launch line (D2) is rendered by `buildAgyStartContent()` in `src/agy-spawn.ts` inside the same setsid + SIGHUP-ignore + `ib write-pid` + wait + exit-check skeleton as codex. The PID is stored as `claude_pid` (name preserved so the watchdog/dashboard readers are unchanged). Two files are written into the worktree at spawn (regenerated on resume so permission edits take effect):

- `<worktree>/.agents/hooks.json` — the `itsybitsy` named hook registration for PreToolUse/PreInvocation/Stop (`buildAgyHooksJson`, `src/agy-config.ts`).
- `<worktree>/.agents/rules/itsybitsy-agent.md` — the `trigger: always_on` rule file (`buildAgyRulesFile`): the role text plus the skills catalogue, nothing else. agy loads it next to the repo's own `AGENTS.md`.

Both are appended to `<worktree>/.gitignore` (`appendGitignoreEntries`), and the spawn is refused if either is already tracked (`refuseIfTracked`, D7). `ensureAgyTrustedWorkspace` / `removeAgyTrustedWorkspace` do the lock-guarded read-modify-write of `~/.gemini/antigravity-cli/settings.json` (D5/D13).

agy gets user-wide instructions only from its own global `~/.gemini/GEMINI.md` (symlink it to `~/.claude/CLAUDE.md` to share one file; the `~/.gemini` runtime root and the `_all.md` `~/.claude` read floor make both the link and the target readable under the kernel sandbox). Retire agy agents spawned before this change (§18.7).

### 19.4 Hook Architecture (agy side)

| Hook | Subcommand | Handler | Purpose |
|---|---|---|---|
| **PreToolUse** | `ib hooks agy-pre-tool-use <id>` | `src/hooks/agy-pre-tool-use.ts` | Translate the agy tool call to a synthetic Claude call and run the existing `checkPathAccess`; deny-by-default. Logs each denial. |
| **PreInvocation** | `ib hooks agy-pre-invocation <id>` | `src/hooks/agy-pre-invocation.ts` | `writeAgentState("running")`, capture `agy_conversation_id`, touch `<agentDir>/agy-hook-heartbeat` (the liveness marker). |
| **Stop** | `ib hooks agy-stop <id>` | `src/hooks/agy-stop.ts` | Write `waiting`/`complete` from the transcript tail; return the `continue` nudge on uncommitted work (D9). |

Tool translation (`src/hooks/agy-tools.ts`) maps `run_command`→`Bash`, `view_file`→`Read`, `list_dir`→`LS`, `find_by_name`→`Glob`, `grep_search`→`Grep`, `write_to_file`→`Write`, `replace_file_content`→`Edit`, `multi_replace_file_content`→`MultiEdit`, `read_url_content`→`WebFetch`, `search_web`→`WebSearch`, `manage_task`→`TodoWrite`; the three sub-agent tools always deny (D8); unknown tools deny unless allow-listed by raw name; a file tool with a missing path arg denies. File tools and recognizable literal `run_command` paths are checked against normalized `meta.paths` plus agy runtime roots; Claude's project/scratchpad roots are excluded. The Bash scanner is advisory and is not full shell confinement. All three handlers run through `src/hooks/agy-dispatcher.ts`, which — because agy's contract is fail-closed — emits an explicit deny (PreToolUse) or `{}` (PreInvocation/Stop) on any error and always exits 0 in production; `--dry-run` is the only path that may exit non-zero (the spawn precheck).

### 19.5 Spawn, Resume, Teardown

`newAgent()` / `resumeAgent()` in `src/ib-commands.ts` branch on `parseModel(model).cli === "agy"`: skip `.claude/settings.local.json`; refuse a tracked boundary file (D7); write the two worktree files + gitignore; `ensureAgyTrustedWorkspace(realpath(worktree))` BEFORE tmux (D5); run the dispatcher `--dry-run` precheck for all three events; generate `start.sh`/`resume.sh` with the `sandbox-exec` + proxy wrapper only when enabled, with the agy-only `~/.gemini` runtime write root in the profile. Resume requires `meta.agy_conversation_id` (captured by the first PreInvocation), regenerates the worktree files, re-trusts, re-prechecks, and re-passes `--model` + effort (agy resume remembers neither). Teardown (`archiveAgent`/nuke/retire) calls `untrustAgyWorkspaceForTeardown` best-effort. `--coordinator` with `agy:` is rejected (D11-style stub).

Agy requires a real isolated worktree. Creation rejects `--no-worktree` before
any allocation or persistent mutation. Resume and rehire reject agy metadata
with `worktree: false` before regenerating hook/rule files or changing trusted
workspace state.

`ib sandbox refresh` treats agy like every other CLI: it re-derives the frozen
paths/rules and sandbox policy, then follows the ordinary resume path using the
resolved toggle. Both paths keep `--dangerously-skip-permissions` and
`--mode=accept-edits` plus the fail-closed hooks; enabled mode adds the kernel
wrapper, while disabled mode restores the pre-sandbox process boundary.

At spawn, `agy --version` is stamped into `meta.agy_version` (best effort). The probe (`src/agy-version.ts`, `probeAgyVersion`) runs with **stdin explicitly `"ignore"` and a hard 5s timeout** — agy 1.1.23 blocks forever on an inherited unclosed stdin, so without this the spawn hung at a blank pane. On timeout the child is killed and the field is stamped `""`. The three `agy-* --dry-run` prechecks share the same discipline (stdin `"ignore"` + a 15s timeout in `DispatcherDryRunContext.run`).

### 19.6 Watchdog (agy side)

The three claude-only behaviors (`handleRateLimited`, `handleApiError`, the permission auto-accept Enter) skip `agy` via their `metadataCliOrClaude` gate. `runPerAgentWatchdog` adds an `agy` branch: **Enter** when the pane shows `Do you trust the contents of this project?` (fallback only — logged loudly, since pre-trust should have suppressed it) and literal **`0`** when it shows `How's the CLI experience so far?`, both under `runSessionExclusive` like the claude auto-accept Enter. **Liveness:** if `<agentDir>/agy-hook-heartbeat` never appears within 60s of spawn (`AGY_HEARTBEAT_GRACE_MS`, from `meta.created_epoch`), the watchdog logs `[watchdog] agy hooks never fired — check auth mode (API-key auth disables hooks) and the agy log` **once** and notifies the manager **once** (no kill in v1).

### 19.7 State Detection (agy side)

Gemini background processes keep an otherwise `waiting` agent derived as `running` while the current input box has a separator-bounded task section containing `● [HH:MM:SS] <command> running`, followed by a recognized agy status footer. This uses the shared background-task detector, so watchdog waiting notifications are suppressed and dashboard reads use the same result through both live captures and the transient cache. Stored `complete` remains authoritative. Matching rows above the latest input box are ignored, and the override clears when the row disappears. The agy parser and CLI auto-detection recognize the same live section; the parser checks it after completion and before WAITING/idle. See `SPEC-ANTIGRAVITY-CLI.md` §4.6 for the captured fixture.

Like codex, agy's PRIMARY state comes from the hooks writing `meta.json`; `parseStateForCli`/`parseState` gain an `agy` branch (`parseAgyState`, `isAgyTmuxOutput` in `src/parse-state.ts`) as the tmux fallback/override: `esc to cancel` bottom-left or a Braille-spinner activity line (`⢿`/`⣯`/`⣻` + Running/Generating/Reading…) → running; the completion sentinel → complete; `WAITING` → waiting; the trust card → creating; `? for shortcuts` (or a bare `>` between `────` separators) → waiting (defers to the meta state). The Gemini individual-quota screen overrides the stored state as described in §1.3. The `api_error` and `compacting` overrides still await captured examples. The dashboard chrome slicer gets an `agy` detector (`findAgyInputChromeLogical`, `src/tui/wrap.ts`): the input box is anchored on the latest `>` and its surrounding `────` separators, guarded by an agy status footer, with no-trim fallback. A background-task section adds a third separator and remains in the status area alongside the model/context footer. `ib state` recognizes `agy --dangerously-skip-permissions` / `agy --conversation` command lines whose cwd is inside a registered worktree as agent processes (same tracked/orphan rules as `claude --resume`).

### 19.8 Cross-Cutting Impact (Four-Perspective Checklist)

1. **General agent functionality** — **affected.** New agy spawn/resume branches; two new optional meta fields (`agy_conversation_id`, `agy_version`); two generated worktree files + a global `trustedWorkspaces` entry (the only global mutation).
2. **Hooks** — **affected.** Three new agy-side hook handlers (PreToolUse/PreInvocation/Stop) through a fail-CLOSED dispatcher with `--dry-run`; registered via the workspace `.agents/hooks.json` file (no inline flag exists). Claude/codex hooks unchanged.
3. **Watchdog** — **affected.** claude-only branches skip agy; new trust-card/survey fallback keystrokes and a hook-heartbeat liveness warning (§19.6). Status notices check Gemini quota at enqueue and delivery (§8.5).
4. **`ib watch` / dashboard** — **affected (minor).** Model column renders `agy:<slug>` verbatim; the chrome slicer gains an agy input-box detector; the pane is screen-only (alt-screen, D11). No new panes/modes.

### 19.9 Open Risks

From `SPEC-ANTIGRAVITY-CLI.md` §6 (see there for the full list):

| # | Risk |
|---|------|
| 1 | **Version drift.** 1.1.23 behavior (silent deny, fail-closed, `-i`, payload keys) can change; `agy --version` is stamped into `meta.agy_version` and fixtures are dated. |
| 2 | **Trust-file races.** agy rewrites `settings.json` on every trust accept/change; the lock protects itsybitsy from itsybitsy only. Mitigation: the watchdog fallback (D10) + re-trust on resume. |
| 3 | **Hooks silently absent under API-key auth** (issue #893). The heartbeat check (§19.6) surfaces it; v1 only warns. |
| 8 | **codex handler omits `checkIbCommandAccess` (parity gap).** The agy PreToolUse handler added the manager-only-`ib`-subcommand relationship check; the codex handler still lacks it (a codex agent with `Bash(ib:*)` can run `ib retire/merge/…` against agents it does not manage). Tracked as a codex-side follow-up. |
| 9 | **Advisory shell scanning is incomplete (accepted).** The Phase B scanner denies recognizable literal paths outside the shared `paths:` table, so direct `cat ~/.ssh/id_rsa` is no longer the current example of an allowed read. Dynamic expansion, subprocesses, and unrecognized command shapes can evade a string scanner. When enabled, agy runs inside `sandbox-exec`, so the kernel refuses such a read regardless. Disabled mode restores pre-sandbox process confinement and retains the same prompt-free, fail-closed hooks; the scanner is the advisory diagnostic layer, not complete process confinement. |
| 10 | **macOS Gatekeeper can stall every `agy` exec** in the dynamic loader when the quarantined Homebrew binary's notarization check cannot reach Apple (observed 2026-09-02: `syspolicyd` "Security policy would not allow process" + a 30s QUIC lookup with 0 bytes). The spawn then sits at a blank pane with no agy log; the remedy is on the user side (approve or de-quarantine the binary). |

### 19.10 Reference: SPEC-ANTIGRAVITY-CLI.md

The design source-of-truth is **`SPEC-ANTIGRAVITY-CLI.md`** in the repo root; `ANTIGRAVITY-CLI-NOTES.md` §17 carries the evidence (spike captures, payloads, TUI strings). Future agy SPEC changes update `SPEC-ANTIGRAVITY-CLI.md` first, then this §19 follows.

---

## 20. Peering: Pairing and the Trusted Link in `ib watch`

Two installs pair over [iroh](https://www.iroh.computer) so that each trusts the other's key, and then poll each other's agents over a trusted link. The Agents tree shows peer agents and coordinators and accepts text messages for them, and `C` attaches a terminal to a peer's agent (§20.4 **Remote terminal**). The design is `docs/plans/iroh-peering.md`; this section also covers unified repos and the remote system coordinator view. The identity, `peers.json`, the endpoint lock, `ib peer` and `ib export-logs` are in §12.1.3.

Ids are ed25519 public keys written as 64 lowercase hex characters; the short id is the first 10.

### 20.1 Peers Tab

Peers is the third tab of the `h` setup dialog. Press `h` then `3`, or press `I` to open the tab directly. Both keys are listed under App in `?` help. Entering Peers binds the endpoint if needed (§20.3).

**Idle view:**

- this install's full id, from `secret.key` without loading the addon (the key is created if missing), wrapped when the dialog is narrow;
- the endpoint status: `starting…` while the addon loads and binds, `accepting pairing requests while this tab is visible` once bound, `peering disabled: ib watch pid N owns the endpoint` when another live `ib watch` holds the lock, `peering unavailable; retrying in N s` with `last error: <error>` under it while an automatic rebind is pending (§20.3; N counts down each second, rounded up, at least 1), or `peering unavailable: <error>` when none is;
- the paired peers from `peers.json`, name and short id, up to 10 (the rest are counted), or the file's error when it is malformed. Each row shows the peer's link status as a colored word (§20.4). A newly paired peer shows yellow `connecting`, including before its first poll. An offline peer's last error, when available, appears on the line below.
- a **Pair with id** input and a **Publish agent types and SSH files** button below it.

**Pair with id.** Enter trims and lowercases the input and requires exactly 64 hex characters. Empty input, anything else, and this install's own id each show an error inline, under the input; typing clears it. Pairing also needs the endpoint bound, and no other pairing pending. The input uses the plain input dialog's editing rules, so a pasted id works whether it arrives as a bracketed paste (pi-tui reassembles one and delivers it as a single `\x1b[200~…\x1b[201~` chunk), a bracketed paste split across reads, or plain text.

**Selecting a paired peer.** The **Pair with id** input has focus when the tab opens. In the idle view, Up or `k` in the input selects the last listed peer (with none listed, nothing happens). On a peer, Up/`k` moves to the previous one and stays on the first; Down/`j` moves to the next one, and from the last returns focus to the input. Down/`j` in the input selects **Publish agent types and SSH files**. Up/`k` on the button returns to the input. `j` and `k` move even while the input has focus, since an id is hex and never contains them; every other key types as before, and a paste keeps `j` and `k` as text. Only the listed peers (the first 10) can be selected. The selection follows the peer's id, so a re-read of `peers.json` keeps it; when the selected peer leaves the list (`ib peer remove`, or a `peers.json` that no longer reads), the input has focus again. The selected row is marked as on the Scheduled tab (§21.4): `> ` in green in place of its indent, with the name bold. It stays on screen: when the rows do not all fit, rows above it are left out, and the `…and N more` count includes them. While a peer has focus, the input is drawn without its `█` cursor, the number keys switch tabs again, and the hint reads `Enter: reconnect    Delete: remove    Esc: close`. The input hint includes the key to select the publish button. Esc on a peer closes the dialog.

**Publish agent types and SSH files.** From the **Pair with id** input, press Down, then Enter or Space to review the publish. The confirmation describes both directories and warns that an absent publisher `~/.itsybitsy/ssh/` deletes the receiver’s SSH directory. Press `y` to publish to all paired peers. Publishing requires a human terminal and the dashboard that owns the peer endpoint. Both machines must support the combined operation. Pairing grants either machine permission to replace the other machine’s SSH files and types, including shared instruction and permission layers such as `_all.md`. Only the sender is prompted.

Each receiver saves a ZIP under `~/.itsybitsy/agent-types-backups/` with its existing top-level Markdown and its previous `ssh/` tree, if present. The backup includes that tree even when the publish deletes it. Each completed publish keeps a separate backup until the receiver’s operator removes it. The receiver then replaces its top-level Markdown set in `~/.itsybitsy/agent-types/` and mirrors the entire `~/.itsybitsy/ssh/` tree. Files absent from the snapshot are removed. An existing empty agent-types directory clears the receiver’s Markdown definitions. An existing empty SSH directory yields a present but empty directory on the receiver. A missing agent-types source directory or a symlinked top-level Markdown file on either machine produces an error before replacement. The SSH mirror preserves ordinary permission bits, including executable bits. Set Git’s `core.sshCommand` to the local wrapper path and load the identity into `ssh-agent` separately on each machine.

Short overlays use a compact confirmation. When there is too little room for the scope, warning and key hints, the prompt asks the user to resize. The `y` key is active only after the confirmation fits and has been drawn at the current terminal size. After confirmation, Esc closes setup while the transfer continues. Reopening Peers shows its progress or the result for each peer. Publish again to reach a machine that was offline. If the reply was lost after the snapshot was sent, check that receiver before retrying.

**Reconnect.** Enter on a selected peer closes this machine's own trusted connection to it, the one its poller dialed, if one is open, and polls it at once instead of on the next 5 s tick (§20.4 **Poller**). The row shows yellow `connecting` from the Enter until that poll's outcome. The close is this side's own, so it is never shown or logged as a failure. Everything running on that connection ends with it: this machine's sends and remote starts to the peer (attachments included), its lifecycle, permission and acknowledge requests, its pane, diff and prompt reads, `ib export-logs` copies from the peer, remote terminals (`C`) on the peer's agents, and the agents poll, even one kept open through a transfer (§20.4 **Slow links**). A reconnect the user asks for does not wait for a transfer. A connection the other machine dialed to this one is not touched, so what it carries (its sends and starts to this machine, its terminals on this machine's agents) goes on. When the endpoint is not bound, Enter changes nothing and the reason shows inline in red under the input, as for pairing: `Peering is still starting; try again in a moment.`, `Peering is disabled: ib watch pid N owns the endpoint.`, or `Peering is unavailable: <error>`. A peer paired since the poller's last tick shows `Not polled yet: its first poll starts within 5 s.` Moving the selection clears the error.

**Remove.** Delete (the forward-delete key, `\x1b[3~`) or Backspace on a selected peer (the key labelled "delete" on a Mac keyboard sends Backspace) shows a prompt in place of the **Pair with id** area: `Remove "<name>" (<short id>)?`, then `This machine stops polling it. The other machine keeps its own entry until it removes this one.`, and the hint `Enter or y: remove    Esc or n: cancel`. Confirming removes the entry from `peers.json` by its full id, never by its name, which can be ambiguous (`removePeer`, §12.1.3). The tab then re-reads the list, and the poller drops the peer's link at once rather than on its next tick: the connection closes with code 0 (`removed`) and `watch.log` gets the poller's `stopped polling` line (§20.4). `Removing…` shows until the removal finishes; until then only Esc acts, and it closes the dialog. Then the peer that took the removed one's place is selected, else the new last peer, else the input. When `peers.json` no longer lists the peer (it was removed elsewhere meanwhile), `<name> was already removed.` shows inline in red under the input (the short id when the name is unknown), and the selection moves as after a removal. A write that fails shows `Could not remove <name>: <error>` the same way and keeps the selection. Removal is local: the other machine is not told and keeps its own entry, and its polls of this machine then fail with `not a peer` (§20.4 **Allowlist**). A prompt whose peer leaves the list meanwhile is cancelled.

**Sessions and focus.** Selecting, reconnecting and removing work only in the idle view. A pairing session that starts while a peer is selected or the prompt is open (an incoming request) takes over the pairing area as usual, ending the selection and the prompt. When the session ends, the idle view returns with the input focused.

**Initiator (A) stages:**

1. `Connecting to <B short id>…` while dialing and sending `pair-hello`.
2. Code entry: `<B short id> is showing a pairing code. Type it here.`, then a **Code** input labelled with A's own short id, so it can be checked against B's screen. Enter normalizes the code (§20.2); a code that is not 8 alphabet characters shows an inline error and is not sent, so B's one attempt is not spent.
3. `Checking the code with <B short id>…`.
4. Name entry (§20.2), then the result.

**Responder (B) stages:**

1. `Pairing request from <A short id>…` for the moment B checks `peers.json`.
2. `Pairing request from <A short id>. Code: XXXX-XXXX. Expires in 2 min.`
3. Name entry, then the result.

**Name entry.** After `pair-ok`, each side shows `Paired with <short id>.` and the prompt `Name for <short id>:`. Enter saves the typed name with `addPeer`, which replaces the entry by id and keeps its `pairedAt`; the name is sanitized (§12.1.3). Esc, or Enter on a blank input, keeps the saved name: the short id for a new peer, or the name A already gave B. A typed name is checked first, as it would be stored, and refused inline in red under the input (typing clears it) by the rules in §20.2 **Peer names**. Names are local and never sent. B skips name entry when A was already paired (§20.2): it keeps the name it has and shows `<A short id> was already paired, as "<name>".`

**Results.** Success shows `Paired with "<name>" (<short id>).` Failures show one of: `Pairing refused: <id> does not have its Peers tab open.`, `Pairing refused: <id> is busy with another pairing.`, `Wrong code. Pairing failed; start again from the install that dials.`, `The code expired. Pairing failed.`, `Pairing cancelled.`, `Connection failed: <detail>`, or `Pairing failed: <detail>` (a malformed message, or a save that failed). Press Enter or Esc to return to the idle Peers view. Tab, Shift+Tab, `1`, `2` and `4` switch tabs, whatever row is selected (§20.5).

**Esc** cancels while the protocol runs (connecting, code entry, verifying, B's request and code), which closes the connection with the cancel code and returns to the idle view; the other side shows `Pairing cancelled.` At the name prompt it keeps the saved name, on a result it returns to the idle view, in the remove prompt it cancels the prompt, and in the idle view (the input or a selected peer) it closes the dialog. Once A has `pair-ok` or B has accepted the code, the pairing can no longer be cancelled. Setup handles tab navigation (§10.1). Other keys stay in the Peers tab.

Switching to Hooks, Config or Scheduled, closing setup, or replacing it with another dialog stops B from accepting requests and cancels a pending pairing. The endpoint stays bound. Returning to Peers enables pairing again.

### 20.2 Pair Protocol

ALPN `itsybitsy/pair/1`, one connection per pairing (`src/peers/pairing.ts`). Each request and its reply use their own bi stream: the initiator opens it, writes one JSON object and calls `finish`; the responder reads it with `readToEnd(4096)`, writes one JSON reply on the same stream and calls `finish`.

| Direction | Message |
|---|---|
| A→B | `{"op":"pair-hello"}` |
| B→A | `{"op":"pair-code-shown"}`, `{"op":"pair-refused","reason":"not-accepting"\|"busy"}`, or `{"op":"pair-ok"}` |
| A→B | `{"op":"pair-code","code":"..."}` |
| B→A | `{"op":"pair-ok"}` or `{"op":"pair-fail","reason":"wrong-code"\|"expired"}` |

**B's rules:**

1. Admit a `pair-hello` only while B's Peers tab is visible and no other pairing, incoming or outgoing, is pending (a session is pending until its result, name entry included). Otherwise reply `pair-refused` with `not-accepting` or `busy`. The check and the claim are one synchronous step, so two requests cannot both be admitted.
2. If A's id (`remoteId`, authenticated by the handshake) is already in B's `peers.json`, reply `pair-ok` with no code: B already trusts that key. This also repairs a lost final reply.
3. Otherwise generate a code, show it, and reply `pair-code-shown`.
4. One attempt per code: whatever the next message, the code is discarded. A code that arrives at or after expiry gets `pair-fail expired`, even when right. A wrong code gets `pair-fail wrong-code`. A right code: B saves A with `addPeer` (name = A's short id) **before** replying `pair-ok`.
5. At expiry (2 minutes) B discards the code and closes the connection with the expired code; A shows the expiry.

A saves B when it reads `pair-ok`, keeping a name it already gave B, then closes.

**Peer names.** A peer's stored name is the machine segment of its rows' keys in `ib watch` (§17.1 Row keys) and what the tree, the `Machine:` row, dialogs and notices show. `peers.json` keeps it as typed (sanitized, §12.1.3). Commands, fully qualified ids and agent-visible text use its clean form, `cleanPeerName` (§17.1 **Clean names**): `Laptop B` is `laptop-b` in `laptop-b/repo/agent`, `[sent by laptop-b/@system]`, `laptop-b retired <id>` and the info panel's `Full id:`, and a typed `Laptop B/…` or `laptop-b/…` both name it. A stored name with no clean form is named by its short id. So the name prompt (§20.1) keeps both forms apart. `peerNameProblem` (`src/peers/store.ts`) checks the typed name as `sanitizePeerName` would store it and refuses it when:

- it starts with `@`, which introduces a local repo address. The Peers tab tells the user to remove and re-pair a peer with an existing name of this form. Machine-name cleaning drops `@` characters.
- it contains `/` (the key separator): `A name cannot contain "/".`;
- its clean form equals this machine's clean name (§17.1, `~/.itsybitsy/machine-name`): `"<machine>" is this machine's name.`, with ` (both are "<clean>" in commands)` before the period when the two differ in more than case;
- its clean form equals another peer's clean name in `peers.json`: `Another peer is already named "<name>".`, with the same addition. The peer being named may keep, or re-type, its own saved name.

Esc, or a blank name, still keeps the saved name (a new peer's short id, which is unique enough). The store also refuses new or changed names beginning with `@`. Existing entries retain their names, even when two clean forms collide; such a machine segment then matches both peers.

**Closing.** B always sends the last message, then waits for A to close (A closes as soon as it has read it), so a close cannot race the reply; B closes after 5 s at the latest. Other closes carry a code the other side maps to what it shows:

| Code | Meaning | The other side shows |
|---|---|---|
| 0 | done, after the last message | — |
| 1 | cancelled (Esc) | `Pairing cancelled.` |
| 2 | expired (B's timer) | `The code expired. Pairing failed.` |
| 3 | error; the reason says which | `Pairing failed: the other side reported: <reason>` |

A connection that closes without one of these codes (a timeout, the other `ib watch` exiting) is a connection failure. Text from the other side is stripped of control and format characters (`\p{Cc}`, `\p{Cf}`: escapes, newlines, bidi overrides, zero-width marks) and capped before it is shown.

**Malformed input.** A message that is not UTF-8, not JSON, not an object, longer than 4096 bytes, has an unknown op or reason, or arrives out of turn closes the connection with code 3 and the reason (e.g. `message is not JSON`, `unknown op "x"`, `expected pair-hello, got pair-code`).

**Code** (`src/peers/pair-code.ts`): 8 characters of Crockford base32 (`0123456789ABCDEFGHJKMNPQRSTVWXYZ`) from `crypto.getRandomValues`, each `byte & 31`, which is unbiased; 40 bits. Shown as `XXXX-XXXX`. Input is uppercased, dashes and spaces are dropped, O reads as 0, I and L as 1. Compared with `crypto.timingSafeEqual`; a length mismatch is not equal.

### 20.3 Endpoint in `ib watch`

`src/peers/service.ts`; `launchDashboard` creates it.

- **Binding.** The endpoint binds at boot or on entering Peers, as below, and again through the automatic rebind after a failure (below); one bind runs at a time, and a bound endpoint is never bound again:
  - **At boot**, when `peers.json` lists at least one peer. `launchDashboard` starts this in the background, the way Telegram boots, once `watcher.start()` has resolved: the dashboard and the first agent tree draw first, the one-time stall below stays out of the watcher's first scan, and the trusted link never answers with the empty list from before that scan. `watch.log` gets `peering: binding at boot for N paired peer(s)`. With no peers (no file, or an empty list) nothing is loaded or bound, and an install that never pairs never touches the network. A malformed `peers.json` binds nothing; `watch.log` gets `peering: not binding at boot: <error>`, and the tab shows the error.
  - **When the Peers tab opens** and nothing is bound yet. The tab draws first and shows `starting…` while the bind runs.

  The watcher takes the endpoint lock (§12.1.3) and runs transfer recovery even if the peer registry is empty or unreadable. When binding is required, it loads the identity and the addon and binds with the n0 preset and both ALPNs: `itsybitsy/pair/1` (§20.2) and `itsybitsy/peer/1` (§20.4). Loading the addon is not off the event loop: `import("@number0/iroh")` evaluates the napi module synchronously, so the first bind stalls the UI once, for about a third of a second (230–400 ms in the compiled binary). For a paired install that stall happens at boot, just after the first agent tree has drawn; for an unpaired one, when Peers first opens, after the tab has drawn. The module stays loaded, so later opens and rebinds do not stall. When another live `ib watch` holds the lock, nothing binds; the status says which pid, and `watch.log` gets `peering disabled: ib watch pid N owns the endpoint`. Each later visit to Peers retries the lock, so peering moves here once the owner exits. A bind that fails (loading the identity, an error taking the lock, loading the addon, binding the socket) releases the lock, shows the error, and arms the automatic rebind (below).
- **Lifetime.** Once bound, the endpoint stays up, even after leaving Peers, until `ib watch` exits or the accept loop fails (below); after a loop failure it is closed and the automatic rebind binds it again. Binding starts the poller (§20.4). On exit it cancels a pending rebind and any pairing, stops the poller, then closes the endpoint (which resolves the pending `acceptNext`; until then it keeps Bun alive) and releases the lock, raced against a 2 s timeout like the Telegram shutdown. A failed accept loop stops the poller the same way.
- **Accept loop.** Each incoming connection runs in its own task with its own error handling, so a failed handshake or a bad peer never stops the loop. Connections are dispatched by ALPN: the pair ALPN to §20.2, the peer ALPN to §20.4, and any other is closed. A pair connection that sends no `pair-hello` within 10 s, or whose `pair-hello` read fails, is closed with code 3. If the loop itself fails (`acceptNext` throws), any pairing in progress is cancelled, the endpoint is closed and the lock released, and the status shows `peering unavailable: accept loop stopped: <error>`; only once that close is done is the automatic rebind armed, so it binds afresh rather than next to the old endpoint.
- **Automatic rebind.** After a failure (a failed bind, or a failed accept loop once its endpoint is closed), the service rebinds on its own, through the same path as boot and the Peers tab: the lock, transfer recovery, identity loading, binding, then polling.
  - **Backoff.** The first rebind waits 5 s; each further failure in the same run doubles the wait, up to 60 s (5, 10, 20, 40, 60, 60, … s). A rebind resets it only once its endpoint has stayed up for 60 s (on the injected clock); an accept loop that dies sooner is one more failure of the same run, so an endpoint that binds and then fails at once backs off like any other failure instead of rebinding every 5 s. Giving up (below) also resets it, so the next run of failures starts at 5 s again.
  - **Only while needed.** It retries only while the Peers tab is visible or `peers.json` lists at least one peer. When a failure happens with neither (the last-read peer list is empty and the tab is hidden), no rebind is armed. When the timer fires, it re-reads `peers.json` first (unless the tab is visible) and binds nothing if the file lists no peer or cannot be read; the error stays shown.
  - **Lock contention.** A watcher that finds another live owner displays `disabled`. Its 30-second recovery tick or reopening Peers retries the full start path. A successful takeover runs recovery and binds if paired or the tab is visible. Shutdown cancels a pending rebind, and a rebind that fires during shutdown does nothing.
  - **The Peers tab.** Opening the Peers tab while a rebind is pending cancels it and binds at once; if that bind fails too, the next wait continues the backoff. At most one bind runs at a time: a bind, or a failed endpoint's close, holds the service until its rebind is armed, so entering Peers in the meantime starts nothing, and each failure leaves at most one endpoint and one lock owner. While a rebind is pending and the tab is visible, the tab's countdown (§20.1) is redrawn every second.
  - **Logging.** Each failure is one `watch.log` line that says what happens next: `peering: <failure>; retrying in N s` (the failure is `could not load this install's identity: <error>`, `could not take the endpoint lock: <error>`, `could not bind the endpoint: <error>`, or `accept loop stopped: <error>`, which is also logged as `…; closing the endpoint` when it happens, since that close comes first). Once the wait is at the 60 s cap, the line reads `peering: <failure>; retrying every 60 s, not logging this error again until it changes`, and the same failure again is not logged; a different one is, the same way. When the repeating failure is an accept-loop failure, each cycle is a bind that comes up and then fails, and while that failure stays the quiet one, EVERY bind is unlogged: no `endpoint bound as`, however that bind then ends (failing the same way, failing differently, or staying up). The close lines of a repeat of the same failure (`…; closing the endpoint`, `endpoint closed`) are not logged either. A different failure is logged as usual, and a bind that stays up is reported when the 60 s stability check fires and logs its recovery. A bind that succeeds after a repeating bind-stage failure (identity, lock, bind) is a change, not a repeat, so its `endpoint bound as` is logged. So a permanent failure, or an endpoint that keeps binding and failing, writes one line, not several a minute. `peering: recovered after N failure(s): the endpoint has stayed up for 60 s` is logged once a rebind has stayed up that long (N counts the unlogged repeats too). Recovery and giving up both end the run, so the next failure is logged again even if it matches the one that was quiet. Giving up logs `peering: <failure>; not retrying: no paired peers and the Peers tab is hidden` for a failure with nothing needing the endpoint, or `peering: not retrying the bind: <why>` (`no paired peers and the Peers tab is hidden`, `could not read peers.json: <error>`, `another ib watch owns the endpoint`) when a pending rebind finds nothing needs it, or finds the lock held. During shutdown a failed bind is logged as `peering: <failure>`, with no retry.
- **Logging.** Bind, lock, refusal, retry, pairing and link results go to `watch.log`, never to stderr.

### 20.4 Trusted Link

ALPN `itsybitsy/peer/1` (`src/peers/peer-link.ts`), served by the accept loop and dialed by the poller (`src/peers/poller.ts`).

**Allowlist.** Only ids in `peers.json` may use the peer ALPN. The responder re-reads `peers.json` for every accepted connection and closes any other id with code 1 (`not a peer`) before reading anything from it. It re-reads the file again for EVERY request on a live connection, twice: when the request's stream is accepted (on its first frame), and right before the request is answered, closing with code 1 when either check says the id is not a peer. The second check matters because a client can open a stream while trusted and finish the request later. So `ib peer remove` takes effect on the next answer, even for a stream opened before the removal, not on the next dial. A `peers.json` that cannot be read refuses. Removal is one-sided: the removed side's polls fail with `not a peer`. A lookup that does not finish is not a "not a peer" answer: one that throws or misses the 60 s IO deadline closes with code 3 and reason `pairing lookup failed`, and one cut short because the connection closed just ends, closing nothing (**Connection log lines** below). That holds for these checks and for the `watch-log` handler's re-check after its read, which is the same check. The other handlers' own re-checks after their asynchronous work still treat a failed lookup as not a peer: the pane, `agent-diff` and `agent-prompt` reads, the right-pane reads (`agent-diff-text`, `agent-status`, `agent-log` and `agent-denials`), the `agent-probe` read, the snapshot ops (`agent-snapshot` and `agent-snapshot-note`), `move-check`, and the framed `send` and `new-agent` close with code 1 (`not a peer`), and `lifecycle`, `acknowledge`, `permissions`, `agent-esc` and a `new-agent` without files reply `Machine is no longer paired`.

**Requests.** Each request uses its own bi stream. For the JSON operations the dialer writes one object and calls `finish`. The responder reads up to 262144 bytes and checks the decoded operation. Only `new-agent` accepts a JSON request over 4096 bytes. The framed `send` and `new-agent` operations have their own 256 KiB header cap. A framed request's first byte is 0 (the header length's high byte): the responder decodes the header once and dispatches on its `op`, including `send`, `new-agent`, and `publish-agent-types-and-ssh`; unknown operations get the error reply `Malformed frame header`. JSON replies carry up to 1048576 bytes. A successful `agent-diff` or `watch-log` reply uses a framed body. The responder calls `finish` after the reply. Requests on one connection are served independently, each with its own error handling.

**Agent type and SSH file publishing.** The Peers button sends a framed request over the existing trusted link. A four-byte big-endian header length precedes a UTF-8 JSON header with `op: "publish-agent-types-and-ssh"` and the body length in `size`. The body is a UTF-8 JSON object `{files, ssh}` followed by FIN. `files` is an array of agent-type `{name, content}` entries. `ssh` is `null` to delete the SSH directory or `{mode, entries}` to mirror it. An empty `entries` array creates an empty directory. Directory entries are `{kind: "directory", path, mode}` and file entries are `{kind: "file", path, mode, content}`. SSH file content is canonical padded standard base64. Paths are relative, with `/` separators and a directory entry for each parent below the root. Modes are integers from 0 through `0o777`. The receiver rejects the old `publish-agent-types` operation, and the sender makes no types-only retry if a peer lacks combined publish support.

The agent-type snapshot can contain up to 128 files, with up to 256 KiB per file and 1 MiB of content in total. The SSH snapshot has the same independent size limits on decoded file bytes and allows up to 128 entries excluding the root, counting both files and directories. SSH paths may occupy up to 1024 UTF-8 bytes, with up to 16 components of up to 255 bytes each. SSH symlinks and special files are refused. The receiver can back up up to 512 existing Markdown files of up to 2 MiB each and 16 MiB in total. The same backup limits apply independently to the SSH tree, counting files and directories toward the entry limit and using the same SSH path limits as the snapshot.

While receiving a slow body, the receiver can send a space to report progress. After validating the body and FIN, it sends a one-byte newline receipt. The sender allows progress on a slow link and then waits up to 30 seconds for the final acknowledgement. The receiver checks pairing again immediately before committing the replacement. A successful JSON reply confirms replacement of the agent types and the mirror or deletion of the SSH directory. A lost reply after FIN leaves the outcome unknown. Receiving a snapshot never triggers another publish.

| Request | Reply |
|---|---|
| `{"op":"agents"}` | `{"op":"agents","repos":[{registryName, displayName, remoteUrl, relPath}, …],"agents":[{id, nickname, repoName, repoRegistryName, repoPath, state, agentType, manager, createdEpoch, model, icon, summary, sandbox}, …],"coordinator":{"state":"<state>"},"questions":[{id, agent, repoRegistryName, question, timestamp}, …]}` |
| `{"op":"agent-pane","repo":"<registry name>","id":"<agent id>","lines":200}` | `{"op":"agent-pane","state":"<state>","text":"<capture>"}`, `{"op":"agent-pane","state":"<state>","text":null}` (no live session) or `{"op":"error","reason":"<message>"}` |
| `{"op":"coordinator-pane","lines":200}` | `{"op":"coordinator-pane","state":"<state>","text":"<capture>"}` or `{"op":"error","reason":"<message>"}` |
| `{"op":"new-agent","repo":"<registry name>","type":"<type>","name":"<optional>","prompt":"<text>","autoRetire":<optional boolean>}` (a start without attachments) | `{"ok":true,"id":"<id>"}` or `{"op":"error","reason":"<message>"}` |
| u32 big-endian byte length, UTF-8 `{"op":"new-agent",repo,type,name?,prompt,autoRetire?,"files":[{name,size,sha256,spellings}, …]}` header, raw file bodies in order, FIN (a start with attachments, **Remote starts** below) | once every file is received, one newline byte (files received), then `{"ok":true,"id":"<id>"}` or `{"op":"error","reason":"<message>"}`; a failure before that is the bare JSON |
| `{"op":"lifecycle","action":"<action>","repo":"<registry name>","id":"<agent>"}` (optional booleans `force`, `keep`, `checkOnly`; `nickname` takes a required `"nickname":"<nickname>"\|null`, `reassign` a required `"manager":"<agent id>"\|null`, **Remote nickname, nuke and reassign** below) | `{"ok":true,"output":"<merge check, kept-agent merge result or warnings>"}` (a merge whose push failed adds `"pushFailure":"<remote>: <git error>"`, and for a closing merge with teardown warnings `"warnings":"<warnings>"`) or `{"op":"error","reason":"<command error>"}` |
| `{"op":"reassign-candidates","repo":"<registry name>","id":"<agent id>"}` (**Remote nickname, nuke and reassign** below) | `{"op":"reassign-candidates","candidates":["<agent id>", …]}` or `{"op":"error","reason":"<message>"}` |
| `{"op":"acknowledge","repo":"<registry name>","id":"<question id>"}` | `{"ok":true}` or `{"op":"error","reason":"<message>"}` |
| `{"op":"permissions","repo":"<registry name>","id":"<agent id>"}`, optionally with one of `"allow":"<entry>"` or `"canSpawnChildren":<boolean>` | `{"ok":true,"canSpawnChildren":<boolean>}` (a change whose message to the agent failed adds `"notifyError":"<reason>"`) or `{"op":"error","reason":"<message>"}` |
| `{"op":"agent-esc","repo":"<registry name>","id":"<agent id>"}` or `{"op":"agent-esc","id":"@system"}` (**Remote Esc** below) | `{"ok":true}` or `{"op":"error","reason":"<message>"}` |
| `{"op":"agent-snapshot","repo":"<registry name>","id":"<agent id>","width":<int>}` (**Remote snapshots** below) | `{"op":"agent-snapshot","name":"snapshot-<timestamp>-<state>","state":"<state>","reason":"<reason>","text":"<unwrapped body>"}` or `{"op":"error","reason":"<message>"}` |
| `{"op":"agent-snapshot-note","repo":"<registry name>","id":"<agent id>","name":"<snapshot name>","note":"<text>"}` | `{"ok":true}` or `{"op":"error","reason":"<message>"}` |
| u32 big-endian byte length, UTF-8 `send` header, raw file bodies in order, FIN | `{"ok":true,"id":"<request uuid>"}` or `{"op":"error","reason":"<message>"}` |
| `{"op":"agent-diff","repo":"<registry name>","id":"<agent id>","base":"main"\|"manager"}` | u32 big-endian header length, UTF-8 `{op:"agent-diff",base,size,sha256,manager}` header (`manager` null, or `{ref,size,sha256}` for the `manager` base), the raw binary patch, then for the `manager` base the manager's raw binary patch, FIN, or a standard JSON error (**Remote agent diffs** below) |
| `{"op":"watch-log"}` | u32 big-endian header length, UTF-8 `{op:"watch-log",now,version,name,files:[{name,size,sha256}, …]}` header, the raw file bodies in order, FIN, or a standard JSON error (**Watch log copies** below) |
| `{"op":"agent-prompt","repo":"<registry name>","id":"<agent id>"}` | `{"op":"agent-prompt","prompt":"<text>"}` or `{"op":"error","reason":"<message>"}` |
| `{"op":"agent-diff-text","repo":"<registry name>","id":"<agent id>"}` | `{"op":"agent-diff-text","text":"<display text>"}` or `{"op":"error","reason":"<message>"}` (**Agent right-pane reads** below) |
| `{"op":"agent-status","repo":"<registry name>","id":"<agent id>"}` | `{"op":"agent-status","text":"<display text>"}` or `{"op":"error","reason":"<message>"}` |
| `{"op":"agent-log","repo":"<registry name>","id":"<agent id>","file":"agent-log"\|"watchdog-log"\|"proxy-log","window":null}` (size only) | `{"op":"agent-log","size":<int>\|null,"window":null}` or `{"op":"error","reason":"<message>"}` |
| `{"op":"agent-log",repo,id,file,"window":{"rows":<int>,"scrollOffset":<int>,"bufferRows":<int>}}` | `{"op":"agent-log","size":<int>\|null,"window":{"lines":[…],"fileSize":<int>,"atTop":<bool>,"isPlaceholder":<bool>,"fileState":"missing"\|"empty"\|null}}` or `{"op":"error","reason":"<message>"}` |
| `{"op":"agent-denials","repo":"<registry name>","id":"<agent id>"}` | `{"op":"agent-denials","total":<int>,"alerts":<int>,"denials":[{timestamp, epoch, line}, …]}` or `{"op":"error","reason":"<message>"}` |
| `{"op":"agent-probe","repo":"<registry name>","id":"<agent id>"}` | `{"op":"agent-probe","lights":{"cli":<bool>\|null,"watchdog":<bool>,"tmux":<bool>},"git":{"cleanliness":"clean"\|"dirty"\|null,"head":"<hex>"\|null,"commits":<int>\|null},"paths":{"allowRead":[…],"allowWrite":[…],"deny":[…]}}` with optional `lights.cliPid`, `lights.watchdogPid`, `lights.tmuxPanePid`, `lights.proxyPid`, and `lights.proxy`, or `{"op":"error","reason":"<message>"}` (**Agent probe** below) |
| terminal frames: an open frame, then data and resize frames, FIN to detach | data frames, then one exit frame, FIN (**Remote terminal** below) |
| any other op | `{"op":"error","reason":"unknown op \"<op>\""}`; the connection stays open |

- The required `coordinator` field carries the state from the local system coordinator row, or JSON null when the watcher has no row. The peer poller keeps this state alongside its latest agent list.
- The `agents` reply includes one repo entry for every local registration, including empty repos. It carries the registry name and the display name (nickname when set). The receiver knows the machine name from its own paired-peer record. Both the local tree and peer replies use the dashboard’s in-memory registrations, so an external `ib add` appears after the dashboard reloads the registry or restarts.
- Each repo entry also carries what "Clone here" (§20.5) needs. `remoteUrl` is the repo's `remote.origin.url` as configured, minus credentials, so an SSH URL stays SSH, or null when `git config --get remote.origin.url` fails or prints nothing. No credential reaches a peer: a `scheme://` URL loses its userinfo (`https://user:token@host/…` and `https://token@host/…` are sent as `https://host/…`), except that an ssh URL keeps its user and loses only the password (`ssh://user:pass@host/…` is sent as `ssh://user@host/…`); an scp-style `user@host:path` is sent unchanged. `relPath` is the repo's path relative to this install's `repos.cloneRoot` (§7.2), both compared after realpath, including the repo folder (`swift-packages/Foo`), and set only when the repo is strictly inside the root, else null. So that the answer costs no IO, the dashboard keeps both in a cache by repo path, re-read in the background whenever its repo list is set (startup, and each registry reload after an add, a New Repo or a clone) and when `repos.cloneRoot` is saved from the dashboard's Setup; only the newest re-read's result is kept, and there is no timer. A repo the cache has not read yet reports null for both. The registry file and `RepoEntry` carry neither field.
- The agent list comes from the watcher's last fully detected snapshot (`watcher.lastDetectedAgents`, injected into the service by `ib watch`): the list it last passed to `onUpdate`, which is what the local tree shows, so an answer costs no IO. Not `watcher.lastAgents`, which a refresh replaces before state detection has run, when every state is still the placeholder `unknown`. Peer replies include active agents with readable metadata, an id matching the directory, a boolean worktree flag, and an empty or valid CLI PID. The system coordinator and local display placeholders are excluded. Each entry carries exactly the thirteen fields above: `nickname`, `agentType` and `manager` are `null` when unset, `state` is the agent's detected, displayed state, `createdEpoch` is the agent's `meta.created_epoch` (seconds), which the receiving tree sorts by (§20.5), and `model` is the agent's `meta.model` (`<cli>:<model>`, §18), which picks the detector that slices the CLI's input box off the agent's capture on the receiving dashboard and is shown as the info panel's `Model:` row (§20.5). An entry without a numeric `createdEpoch` is malformed. `repoName` is the repo's display name (its nickname, else its registry name), what the receiving tree shows; `repoRegistryName` is its registry name (`RepoEntry.name`), what the receiving tree keys the rows by (§17.1 Row keys, §20.5), so a nickname rename on the other install re-keys nothing here. Both installs run the same build, so the field is required, with no fallback for an older peer.
- `icon` and `summary` are what the receiving row and info panel show (§20.5). Both are required strings; an entry without them is malformed. `icon` is the agent's type icon as its own row draws it (`resolveAgentIcon`: `meta.agentIcon`, else `◇` for a repo coordinator, `⚙` for a worker, `◆` otherwise). The receiver strips its control and format characters and cuts it to two cells, so it cannot widen the tree's name column. `summary` is a one-line excerpt of `meta.summary`, else of `meta.prompt` (an empty summary stays empty, as on the local row): newlines become spaces, and it is cut to 160 characters (code points), the last one `…`. The receiver turns control characters into spaces, drops format characters and cuts it to 160 characters again. **Disclosure:** a paired machine sees each listed agent's type icon and up to the first 160 characters of its summary, or of its `meta.prompt` when it has no summary. The agent list includes that one-line excerpt of at most 160 characters, so the prompt of an agent with no summary crosses whole when it has 160 characters or fewer (its newlines as spaces). The rest of a longer prompt crosses only through `agent-prompt`, which the other side sends only while it shows that agent's prompt. The list never carries logs or tmux output.
- `sandbox` is what the receiving info panel shows on its `Sandbox:` line (§11.4, §20.5), as a display projection: the host's own panel text, not its policy. It is required; an entry without it is malformed. It is the host's `kernelSandboxStatus` for the agent, one of `enabled`, `disabled` and `unavailable (unknown CLI)`, and the dialer fails the reply for any other value. The list carries no path lists: an agent's cross only in its `agent-probe` reply (**Agent probe** below), which the dashboard asks for only while that agent's info panel shows. **Disclosure:** a paired machine sees whether each listed agent runs under the itsybitsy kernel sandbox (or that its CLI is unknown here). The sandbox's raw allow rules and its domains never cross.
- A list whose JSON is over 1 MB is replied as `{"op":"error","reason":"the agent list is over 1048576 bytes"}`; a snapshot that throws is replied as `internal error`. Even with every excerpt at its 160-character maximum, the longest `sandbox` text, and every one of those characters one that JSON escapes as 6 bytes, over 800 agents fit (over 1,100 with 4-byte characters).
- A request that exceeds its operation’s cap, is not UTF-8, not JSON, not an object or has no op closes the connection with code 3 and the reason (e.g. `request is not JSON`, `request longer than 4096 bytes`).
- For `agents`, the dialer requires both arrays. Each repo requires strings for `registryName` and `displayName`; its optional `remoteUrl` and `relPath` accept strings, with omission or JSON null decoded as null, and any other type fails the reply. A `remoteUrl` that is empty or contains a control or format character decodes as null rather than being cleaned into another URL; any other URL is kept as sent and checked against the clone URL grammar when `c` is pressed and again before the clone (§20.5). A `relPath` that is absolute, has an empty, `.` or `..` segment, contains a backslash, NUL or any other control or format character, or is longer than 512 characters decodes as null. So does one with a `.git` or `.itsybitsy` segment in any case (`.git`, `swift/.git`, `a/.GIT/x`, `foo/.itsybitsy/agents/x`): Clone here clones to `<cloneRoot>/<relPath>` (§20.5). A clone at `<cloneRoot>/.git` would make the clone root itself a repo whose config, `core.fsmonitor` included, the peer wrote, and one under a local repo's `.itsybitsy` would plant a fake agent folder that ib reads. A segment is compared after NFC, upper-casing and then lower-casing, since APFS's case folding also maps the long s to s (so `.itſybitſy` counts). That also folds the dotless ı to i, which APFS does not; folding more than APFS only refuses more. Each agent requires strings for `id`, `repoName`, `repoRegistryName`, `repoPath` and `state`, and a finite number for `createdEpoch`. The optional `nickname`, `agentType`, `manager` and `model` fields accept strings, with omission or JSON null decoded as null. `icon`, `summary` and `sandbox` are required as their bullets above say. A missing required field or an invalid type fails the reply. The dialer drops extra fields and strips control and format characters (`\p{Cc}` and `\p{Cf}`) from received text, including error reasons.
- The required `questions` array lists the pending `ib ask` questions (§4.2) of the agents in the same reply. It comes from the watcher's pending questions of the same refresh as the agent list (`watcher.lastQuestions`). The responder keeps only the questions whose repo path and agent id match an agent it sends, and names each by that agent's `repoRegistryName`. The dialer requires the array, and strings for `id`, `agent`, `repoRegistryName`, `question` and `timestamp` in each entry; anything else fails the reply. It drops extra fields and strips `\p{Cc}` and `\p{Cf}`, except that `question` keeps its newlines and its tabs become spaces, because the QUESTIONS pane shows multi-line text. It drops an entry whose `repoRegistryName` and `agent` do not name an agent in the same reply. As for the agent list, both installs run the same build, so the field is required, with no fallback for an older peer.

**Message sends.** The header carries `op:"send"`, a UUID, `from`, `target`, the message and a `files` array. Each file declares its name, size in bytes, SHA-256 and original path spellings. The receiver checks its own live count and size limits. Zero in any limit disables even empty attachments. Each receiver allows one active attachment transfer per authenticated peer and two in total, counting both message sends and remote starts with attachments (`receive-attachments.ts`). Excess transfers receive `busy, try again`. A busy agents poll keeps the peer connected. Each client exchange starts one reply reader as soon as the stream opens. That reader consumes the payload and FIN sequentially. On an early reply the writer stops. On a write failure, timeout, or cancellation the client resets the unfinished send half and observes that reader through a single 750 ms grace. A complete peer reply during the grace is authoritative. If the reply is still pending, including when cancellation occurs before the peer answers, the client closes the shared connection, except for an `agents` poll or pane read that timed out while a transfer with the peer is running and has reported progress within its window (60 s by default, 70 s for an outgoing agent type publish), or this machine's `watch-log` or `move-bundle-fetch` reply to the peer ended ok within the last 60 s (**Slow links** below). A stalled framed read gets a bounded error reply before the receiver closes the connection. Up to eight header reads and eight pending replay waiters share the watcher. The header permits 16 distinct spellings per file and 256 overall. The rewrite index accepts up to 64 KiB of distinct expanded spelling forms. A rewritten message, including its mapping, may occupy up to 1 MiB. Before writing, it reserves the outstanding bytes across active transfers and requires free space on `/tmp` for all bodies plus 1 GiB. It consumes exact-length bodies in chunks of up to 64 KiB, verifies each digest and requires FIN. During receipt, numbered private directories (§4.1.2) live under an `incoming/<uuid>.partial` with an adjacent private `<uuid>.owner` record in the private, agent-read-and-write-denied `/tmp/itsybitsy-staging-<uid>/` root. Commit renames the verified snapshot atomically to `/tmp/itsybitsy-attachments-<uuid>` on the same filesystem. Recovery scans only partial snapshots. A failed receipt removes its private partial and sidecar. Once published, a snapshot remains available until OS cleanup. Successful sends with files append the mapping, set `noPassthrough` and report the file count and total MB in the notice and log. Any paired peer can send. The receiver rechecks the authenticated peer’s pairing immediately before enqueue. It trusts the peer’s sender classification (`user`, qualified `agent`, or `system`). A qualified `agent` id's machine segment must pass only the safety rules (`wireSafeMachineName` in `src/machine-name.ts`: no control or format characters, no `/`, trimmed, no leading `@`, at most 32 characters, not `.` or `..`), not the clean form, so a peer on an older `ib` that sends its display name (`MacBook Pro/repo/agent`) is still accepted. A current `ib` sends its clean name. The reverse needs the upgrade: an older receiver matches a reply's machine segment against its pairing names without cleaning, so its agents reach an upgraded machine only by its pairing (display) name until both are upgraded (§17.1 **Mixed versions**). For `system` it derives the label from the pairing record's clean name (`cleanPeerName`, §17.1 **Clean names**). Agent targets resolve only on the receiving machine, within the specified registry repo when present. The receiver remembers accepted ids per authenticated peer for ten minutes, including across reconnects. A repeat acknowledges the original enqueue. Each dashboard or CLI submission creates a fresh wire UUID. Once a stream has opened, no sender retries that UUID on reconnect or watchdog takeover. Recovery of an interrupted claim reports an unknown outcome. The replay cache therefore lives for the lifetime of the receiving watcher. Queue acceptance produces a watch log entry and the notice `<peer> sent a message to <target>`.

Agent hooks protect the handoff directory against tool writes as defense in depth. Sandboxed worktree agents publish through their verified watchdog.

The CLI checks the endpoint owner’s lock and publishes a private request under `~/.itsybitsy/peer-outbox/<uuid>/request.json` (directory 0700, file 0600). The bound watcher polls every 250 ms, moves each ready directory to `.claimed/<uuid>@<worker-pid>-<worker-start>` by rename, sends on the paired, connected link, and publishes `result.json` there by rename. The CLI removes the directory after reading the result. The sender checks the staging volume for the total plus 1 GiB. It compares the named regular file’s device and inode with the verified open handle before requesting a copy-on-write clone from that handle. On a filesystem without clone support, it copies from the handle in cancellable chunks of up to 64 KiB. It verifies the identity, exact size and SHA-256 of the private snapshot before publishing the request. Dashboard staging and incoming transfers share the watcher’s reservation on `/tmp`. Numbered bodies are in `files/<n>`. Before claim, Ctrl-C withdraws the request and reports `cancelled before sending`. After claim, Ctrl-C signals the owner and reports `outcome unknown — check the recipient`. The watcher has ten seconds to claim a ready request. After claim, the waiting CLI monitors the worker’s progress record and each stream operation has a 60-second idle timeout. The service start path acquires the lock before recovery and binds when paired or when the Peers dialog is open. An unpaired owner still runs recovery. A waiting watcher checks for takeover every 30 seconds and runs the same start path. At startup and every 30 seconds the peer-service lock owner checks outgoing snapshots, incomplete receipts and ready, staged and claimed outbox requests. A dead PID or a mismatched start time permits immediate recovery. A matching saved start remains authoritative across clock changes. For a lease awaiting its first stamp, a process born after the record leaves ownership unverifiable and prevents dispatch. An unverifiable directory becomes eligible for removal 24 monotonic hours after the sweeper first observes its inode. Restarting the sweeper restarts this window. Dispatch requires a verified live owner. Shutdown aborts outstanding sends and waits within the dashboard exit budget for transport and file cleanup. Each stream operation has a 60-second idle deadline. Progress on writes and reply reads renews it. The exchange has no overall deadline. An interrupted exchange after FIN may have queued the message and reports `outcome unknown — check the agent`. Neither path automatically retries.

**Coordinator pane.** A paired dashboard can request the responder's own system coordinator. Omitting `lines` requests 200 lines. The responder uses the same joined-line capture with link targets as the local dashboard. It follows the recorded launch pane when the coordinator has a launch record. If neither launch record exists, capture uses the selected pane in the system coordinator’s tmux session. This also serves already-running sessions that predate registration. The fallback has a five-second deadline, and each command for a bound pane has a two-second deadline. The responder kills and reaps a timed-out tmux child. An operational tmux error returns `Coordinator capture failed` and logs the cause on the responder. Both ends filter terminal escapes to the pane's OSC 8 allowlist (`https:`, `http:` and `message:`). The responder checks the pairing again after capture, trims the oldest lines to fit the encoded reply into 1,048,576 bytes, and records the first read by each peer id in `watch.log` once per dashboard run. An unavailable coordinator, including a missing tmux pane, returns `No system coordinator`.

**Agent pane.** The responder matches the registered repo name (case-insensitive) and exact agent id against its own watcher's detected agents. It reads the tmux session from that agent's metadata, checks that its pane is live, and uses the local dashboard's joined-line capture with link targets. The reply carries the detected agent state. An unknown agent gets a standard error reply. An agent whose session is unavailable (none in its metadata, a dead pane, or a capture tmux refuses, the cases its local pane shows as `No active tmux session`) gets `{"op":"agent-pane","state":"<state>","text":null}` instead, so the viewer can show the local no-session panel (§20.5) without matching error text. A capture that misses its five-second deadline is still an error reply. The dialer requires the `text` key: a string, or null on an `agent-pane` reply only; a null on a `coordinator-pane` reply, a missing key or any other type fails the reply as malformed. The responder checks the same shape before it answers, whatever its capture returned: a null or non-string `text` on a `coordinator-pane` reply gets the error reply `Coordinator capture failed`, and a non-string, non-null one on an `agent-pane` reply `Agent capture failed`. The null reply discloses no more than the `agents` reply already does, the agent's detected state, plus the fact that its session is unavailable.

Both pane requests use the shared exchange and teardown rule. Each requests the visible pane height plus its scroll offset plus ten lines. Both ends clamp the count to 200–5,000. Both captures use the same hyperlink filtering, post-capture pairing check and encoded reply limit.

**Agent prompt.** Like a pane read, a prompt read uses the dashboard’s startup human-caller decision and opens no stream while it is pending or denies. The responder matches the agent as for an agent pane and replies with the text its own INITIAL PROMPT pane shows: `prompt.txt`, else `meta.prompt` (or the same placeholder text, such as `No prompt available`). It checks the pairing again after the read. A reply over 1,048,576 bytes is refused with `The prompt is over 1048576 bytes`. The dialer keeps the prompt's line breaks, turns tabs into spaces and strips every other control and format character. The periodic `agents` reply carries only an agent's summary excerpt of at most 160 characters, which is all of its `meta.prompt` when that has 160 characters or fewer and the agent has no summary. Otherwise the prompt crosses only through this request, which the dashboard makes only while it shows the prompt (§20.5).

**Remote agent diffs.** Pressing `o` or `O` on a remote agent row opens the configured local diff tool on a local copy of what the local key shows (§20.5): for `o` the agent's worktree against its merge base with main, for `O` against its manager's current commit (§5.4), committed and uncommitted tracked changes included in both. Both send `agent-diff`, whose required `base` is `main` (`o`) or `manager` (`O`). The dashboard uses its startup human-caller decision and then needs the machine paired (`Machine is no longer paired`) and its link connected (`Machine is disconnected`), as the right-pane reads do, and this machine's repo of the same registry name, matched ignoring case (`Open diff needs <repo> on this machine`). Each refusal is the key's notice, and none of them sends a request.

- **Request.** `repo` and `id` must be strings (`Malformed agent-diff request`), and `base` one of the two values: a missing, non-string or other `base`, an inherited name such as `constructor` included, gets `Unknown diff base`. Every field is checked before anything is read. The dialer always sends `base`.
- **Resolution** is the right-pane reads' (**Agent right-pane reads** below): an agent the `agents` reply lists, by exact id, its repo by registered name ignoring case (`Agent not found` for a wrong repo and an unknown agent alike), and not a coordinator (`Remote coordinators are read-only`): locally neither key reaches one. The worktree is the host's own path for the agent, never a value from the peer; one `stat` of its `.git` checks it (`Worktree no longer exists — agent may have been merged`).
- **`main`.** The host runs `git merge-base HEAD main` (`Could not determine merge-base with main`) and `git diff --binary <base> --` in the worktree. An empty patch is `No changes to show — diff is empty`.
- **`manager`.** The host takes the manager from the agent's own `meta.manager`, never from the request, and refuses as the local `O` does, in its order. No manager is `Agent has no manager — use 'o' to diff against main`. A manager whose branch name the reply could not carry (one that is not a valid agent id, or an `agent/<manager>` over 256 characters), and an `agent/<manager>` that `git rev-parse --verify --quiet agent/<manager>^{commit}` does not resolve, are `Manager branch agent/<manager> not found — manager may have been merged or retired`; nothing in the name reaches git before that check. A `git diff --quiet --no-ext-diff --no-textconv` against that commit that finds no change is `No changes to show — diff is empty`. For a shared-checkout repo coordinator, the host resolves HEAD in the shared checkout and applies the same diff check. It computes the merge base with that HEAD for these workers and with `main` for other workers. It sends two patches from the merge base: `git diff --binary <base> --`, the worktree, which can be empty when the agent changed nothing; and `git diff --binary <base> <manager tip> --`, the manager's tip, which can be empty too. The tip is the commit resolved once, so the check and both patches see the same one. Unlike the local `O`, which needs no merge base, a remote `O` fails without one: the copy is built at it.
- **Patches.** Each `git diff` has `--no-ext-diff --no-textconv`, so a peer's request runs no program the host's git config names for a diff, and the options that make the patch independent of the host's display settings (`diff.noprefix=false`, `diff.mnemonicPrefix=false`, `color.ui=never`, `core.quotePath=true`, `--no-color`, `--no-relative`, the `a/` and `b/` prefixes).
- **Reply.** A successful reply is framed: a u32 big-endian header length, the UTF-8 header `{op:"agent-diff", base, size, sha256, manager}`, the worktree patch, for `manager` the manager's patch, then FIN. `base` is the merge base's full commit id. `manager` is required: null for `main`, and for `manager` `{ref, size, sha256}`, `ref` being `agent/<manager>` or `shared-checkout` for the shared checkout's HEAD. Each patch is at most 64 MiB (67108864 bytes): past it the host stops that git and refuses with `Agent diff exceeds 64 MiB` or `Manager branch diff exceeds 64 MiB`. The dialer requires a `base` of 40 or 64 lowercase hex characters; each `sha256` of 64; each `size` a safe integer up to 64 MiB, at least 1 for the `main` base's patch, which the host never sends empty, and from 0 for the `manager` base's two; `manager` null exactly for the `main` base; and a `ref` of `agent/<valid agent id>` (at most 256 characters) or the literal `shared-checkout`. Anything else is `Malformed agent-diff header`. It reads each body with the transfer idle timeout, checks each SHA-256 (`Agent diff hash mismatch`, `Manager branch diff hash mismatch`) and requires FIN. The dialer has no overall deadline, so a large patch on a slow link still arrives. A JSON error reply's reason is the key's notice, and `busy, try again` is read as a busy reply, shown as the notice too.
- **Bounds.** Both bases run their git as the right-pane reads' DIFF and STATUS do (**Agent right-pane reads** below): each command in its own process group, every stop killing the whole group with SIGKILL, reaping git, then waiting up to 2 s for the rest of the group. One 50 s deadline covers the whole capture, every git it runs included, under the dialer's 60 s wait for the reply's first bytes (the transfer idle timeout). At the deadline the host stops the running git that way, starts no other, and refuses with `Agent diff took longer than 50 s`. The host keeps each command's error output, and the output of every command but the patches, up to 65,536 bytes. A disconnect stops the capture the same way, by the connection's signal; the pairing re-check after it then fails on the closed connection and no reply is written. These bounds are new for `o` too, whose git had none. After the capture the host hashes each patch for the header in 1 MiB parts, paced as a remote snapshot's processing is (**Remote snapshots** below): it gives the event loop back once 10 ms of hashing is spent, so up to 128 MiB of it never holds the loop, and the reply's bytes are those of hashing at once. The hashing comes after the deadline: it starts no process and its work is bounded by the patches' caps. A disconnect stops it at its next yield, and no reply is written.
- **Admission.** `agent-diff` holds one of the right-pane reads' slots (`RightPaneReadSlots`, the **Admission** bullet below) for both bases: past either cap it gets `busy, try again` at once, before any git. It holds the slot until its reply is written, so a large patch on a slow link keeps it while it is written.
- **Pairing.** The host checks the pairing again after its capture, as a right-pane read does (**Allowlist** above).
- **Copy.** After matching the local registration, the dashboard makes a shared clone under the protected staging root and checks that it has the merge base. Without it, the dashboard removes that clone and runs `ib pull` (§9.3) in this machine's repo, when that repo has a remote and its registry name matches no other repo here (ignoring case), as for a pull after a peer merge (**Remote lifecycle commands** below). The pull waits for any automatic pull already running in that repo, and runs without prompts as those do. While it runs, `pulling <repo>…` shows in yellow first in the header alert, ahead of the transient notice and the transfers, so neither can push it past the header's cut. Then the dashboard makes the copy once more from the same reply, sending no second request; it does so after a failed pull too, since its fetch can have brought the base before a later step failed. A copy that then gets ready opens the tool as below (unless the dashboard has begun quitting, which opens no tool), and a copy that fails another way (a patch that no longer applies) gets that failure's notice. If the base is still missing, the key's notice is a refusal, in red (`<short>` is the base's first 10 characters): `Fetch or pull <repo> first: commit <base> from <machine> is not in your copy` when nothing was pulled; `Pull of <repo> failed: <report> · still missing <short> from <machine>` when the pull failed (`<report>` is the short report of a pull after a peer merge, so the reason comes first); and `Pulled <repo> but still missing <short> from <machine> — push it from <machine>` when the pull worked but did not bring the base. After a pull, the errors list also gets the whole refusal, with the full commit id: `Fetch or pull <repo> first: … · pull failed: <report>`, or `Pulled <repo>, but commit <base> from <machine> is still not in your copy — push it from <machine> first`. `watch.log` gets `[peers] ib pull <path> for a remote agent's diff succeeded|failed: <report>`, as a pull after a peer merge logs. With the base, the dashboard detaches the clone's HEAD at the base and sets its `main` to it. For `manager` it then builds the manager's branch: it reads the merge base's tree into a temporary index, applies the manager's patch to it, writes that tree, commits it unsigned with the merge base as its parent, and names the commit `ref`. Only the tree of the manager's tip crosses, never its history, so the branch has the host's tree whatever commits led there. Then it applies the worktree patch, when there is one, to the index and working tree. So the copy's `git diff <base>` for `o` and `git diff agent/<manager>` for `O` are the host's, except for untracked files, which neither patch carries. It launches the configured local diff tool there, with `agent/<manager>` for `O`, and shows the local notice (`Opened diff vs merge-base with main in <tool>`, `Opened diff vs agent/<manager> in <tool>`). At startup, the watcher prunes diff copies older than seven days. A GUI can keep using a recent copy after its launcher exits.
- **Disclosure.** For `main`: the agent's merge-base commit id, and its worktree's committed and uncommitted tracked changes against it, with every changed file's name, contents and binary bytes. For `manager`, also the name of the agent's manager's branch and that branch's own changes against the merge base, the same way. So a paired machine sees the worker's changes against its manager's tip, and the manager's work since the merge base, in full. Untracked files and the manager branch's history (its commits, their messages and authors) never cross.

**Agent right-pane reads.** A remote agent's DIFF, STATUS, AGENT LOG, WATCHDOG LOG, PROXY LOG and DENIALS modes (§20.5) read through `agent-diff-text`, `agent-status`, `agent-log` and `agent-denials`. The agent's machine computes each one with the code its own local mode uses. Like a prompt read, each read uses the dashboard's startup human-caller decision and opens no stream while it is pending or denies. It then needs the machine paired (`Machine is no longer paired`) and its link connected (`Machine is disconnected`). The responder serves only an agent the `agents` reply lists (readable metadata, not the system coordinator), matched by exact id and by registered repo name ignoring case. A wrong repo and an unknown agent both get `Agent not found`. Every request field is checked before anything is read: a missing or non-string `repo` or `id` gets `Expected repo and agent id`. Each read checks the pairing again after its work, as a pane read does (**Allowlist** above). The responder cleans the text before measuring it, and the dialer cleans it again: line breaks are kept, a tab becomes three spaces, and every other control and format character is dropped. A log or denial line stays one line. Every reply is at most 1,048,576 bytes encoded. The dialer requires every reply field with its type and fails anything else as a malformed reply.

- `agent-diff-text` is what the local DIFF pane shows before its colors: `diffAgent`'s output (the agent's branch from its merge base with its parent, §5.4: `git diff <base>..agent/<id>`), else its error output, else `(no output)`. Unlike the `agent-diff` patch that `o` opens, it carries committed changes only. A git failure is shown as that text, as locally, not as an error reply. **Disclosure:** the committed diff of the agent's branch against its parent: the changed files' names, and the contents of their changed lines with git's context lines. A binary change is git's `Binary files … differ` line, without its bytes.
- `agent-status` is what the local STATUS pane shows: `statusAgent`'s output, else its error output, else `(no output)`. **Disclosure:** what `statusAgent` prints: the agent's id, its branch, its worktree path on this machine, the short hashes and subjects of its commits against its parent, the names and short status of its uncommitted files, and the changed files with their line counts.
- Both are top-anchored, as their panes are. A text over the reply cap keeps the leading whole lines that fit and ends with the line `── cut at the 1048576-byte reply limit ──`. Each has a 30 s timeout, since it runs git (`Agent diff request timed out`, `Agent status request timed out`).
- The host bounds the git work itself: the requester's timeout stops nothing on the host, and a disconnect stops it only as the bullet on disconnects below says. Before any git, `diffAgent` and `statusAgent` (local and remote alike) check the agent's worktree with one `stat`, never a listing, so a worktree with a huge top level costs nothing before the bounds apply. A worktree that is missing or is not a directory is `Agent '<id>' has no worktree`, as before. Each git command runs in its own process group (spawned detached, a new session), so stopping it also stops what git started: an external diff, a textconv filter, an fsmonitor hook, a submodule's git. Every stop kills the whole group with SIGKILL, waits for git to exit, then waits up to 2 s more for the rest of the group to be gone. Two limits: a helper that leaves the group with its own `setsid` is beyond this, and a helper still running after git exits normally is not killed, since the group is cleaned up only when a read is stopped. One 25 s deadline covers the whole read, every git command it runs included, so a refusal still reaches the requester inside its 30 s. At the deadline the host stops the running git that way and starts no other. It refuses the read with `Agent diff took longer than 25 s` or `Agent status took longer than 25 s`, never with partial text. The host also keeps at most 1,048,576 bytes of each command's output, and the same of its error output. One byte more stops the reading, stops that git that way and marks the text cut. The host keeps that output only up to its last line break, and the same for the command's other output, which the stop cuts off too, so the partial line is dropped where the cut happens: a STATUS whose commit log was cut still shows its later sections whole, and no partial line appears anywhere in the text. A cut text always ends with the cut line above, even when it would fit the reply. A local DIFF or STATUS pane has neither bound.
- Every `git diff` the host runs for these two reads has `--no-ext-diff --no-textconv`. So a peer's request never runs a program the host's git config names for a diff (`diff.external` or `GIT_EXTERNAL_DIFF`, a `diff.<driver>.command`, a `diff.<driver>.textconv`). Such a program can be slow or costly, or open a window, and the pane re-reads every 2 s. With git's default config the text is exactly what the local pane shows. It differs only where the host configures such a program for a changed file: the remote DIFF then shows git's own patch for that file (a binary one as `Binary files … differ`, a text one as its raw lines), where the local DIFF shows the program's output. STATUS's text is the same in every config. Its diffs are `--stat`, `--numstat` and `--name-status`, which run neither program (checked with git 2.56), so the options there only rule them out on other git versions. The local panes, `ib diff` and `ib status` pass neither option.
- `agent-log` reads one log in the agent's storage folder. Its `file` is a closed enum that the responder maps to a file name: `agent-log` is `agent.log`, `watchdog-log` is `watchdog.log` and `proxy-log` is `sandbox-proxy.log`. Any other value, such as a path, a file name or an inherited name like `constructor`, gets `Unknown log file`. `window` is required. Null asks for the size only: the local loaders stat their file before they read it, and the dashboard's refresh every 2 s needs the same cheap check. Otherwise `window` is an object of three integers, the local `readAgentFileWindow` options: `rows` 1–1000, `scrollOffset` 0–2000 and `bufferRows` 0–2000. A value outside its range, or one that is not an integer, gets `Log window <key> must be an integer from <min> to <max>`; any other `window` gets `Expected a log window or null`. The dialer clamps its own inputs into these ranges. `size` is the file's size, or null when it does not exist. The reply's `window` is null exactly when the request's was. Otherwise it is the local tail window: the file's last `(rows + scrollOffset + bufferRows) × 200` bytes, at least 8 KiB and at most 1,000,000, with the partial first line dropped. `fileState` is `missing` or `empty` on those placeholders and null otherwise. A window over the cap keeps its newest lines that fit and reports `atTop: false`. When even its newest line does not fit, the window becomes the local `<file> line too long to window` placeholder (`isPlaceholder: true`, `fileState: null`). The timeout is 15 s (`Agent log request timed out`). **Disclosure:** a tail window of the agent's `agent.log`, `watchdog.log` or `sandbox-proxy.log`, sized for up to 5,000 lines, and each file's size.
- `agent-denials` applies `parseDenials`' rule to every line of the agent's whole `agent.log`, so a denial older than any window still counts, as on the local DENIALS pane. `total` counts every entry and `alerts` the `[SandboxCollector]` entries among them (the local header's collector alerts). `denials` is the newest 2,000 entries in log order, less the oldest until the reply fits; the totals stay whole. The host scans the log incrementally, so its work and memory stay bounded however long the log is. It reads the log as long as it was when it was opened, 256 KiB at a time, through a streaming UTF-8 decoder, carrying a line across chunks. It counts every entry and every collector alert, but keeps only the newest: at most 2,000 entries, their lines at most 1,048,576 bytes together. A line longer than 1,048,576 characters is still matched and counted by that prefix, and the prefix is all of it the host keeps. The scan has a 12 s deadline, under the requester's 15 s. A scan that does not finish is refused with `Agent denials scan took longer than 12 s`, never answered with partial totals. The dialer requires `0 ≤ alerts ≤ total`, at most `min(total, 2000)` entries, and a string `timestamp`, a finite `epoch` and a string `line` in each entry. The timeout is 15 s (`Agent denials request timed out`). **Disclosure:** every denial line `parseDenials` finds in `agent.log` (hook permission denials, kernel sandbox and proxy denials, collector errors and warnings), the newest up to the cap, with the totals.
- Each host read of a log (the size read, the window read, the denials scan) opens the file once, with `O_NOFOLLOW | O_NONBLOCK`, checks that descriptor with `fstat`, and reads only through it. A log that is a symlink is refused, never followed to the file it points at: `Could not read <file>: ELOOP`. A FIFO cannot block the open. A file put at the path after the open is never read, so the check and the read always see the same file. A log that is not a regular file (a directory, a FIFO) is refused after the open and before any byte is read, with `Could not read <file>: not a regular file`. The size is the descriptor's `fstat` size, so a size-only read needs the file readable too. Only the last path component is checked: the storage folder's path is the host's own. A limit: a log that is a hard link is a regular file, so it is read, whatever other file it is linked to. The local panes keep reading by path and still follow a symlinked log, since they never take a peer's request.
- A disconnect stops the host's work. The responder gives each of the four reads its connection's signal, which aborts when the connection closes. A DIFF or STATUS read then stops its running git as at the deadline (the whole process group killed and gone) and starts no other. The DENIALS scan stops at its next chunk and closes the log. A log read stops before its next read. None of them sends anything: the read throws, and the pairing re-check after it fails on the closed connection, so no reply is written. Each read still keeps its own deadline, since the requester's timeout ends only the requester's wait.
- **Admission.** The host runs at most 2 of these reads at once for each paired machine and 4 in total, counted across all of a machine's connections to this `ib watch` (modelled on the attachment receiver's one transfer per peer and two in total, **Message sends** above). The `agent-probe` read (**Agent probe** below), the `agent-diff` capture that `o` and `O` run (**Remote agent diffs** above), `agent-snapshot` and `agent-snapshot-note` (**Remote snapshots** below), and `r`'s `reassign-candidates` (**Remote nickname, nuke and reassign** below) take the same slots (`RightPaneReadSlots`), counted together with these reads, by every rule of this bullet. A read past either cap gets `busy, try again` at once, before any of its work: no reader runs, so no git and no open. It is not queued, so nothing waits for a slot. The dashboard sends one read at a time per agent (§20.5). The second slot per machine covers the moment its read has the reply while the host has not yet released that read's slot, so the dashboard's next read is not refused. A read takes its slot right before its answer, after the pairing check before it, and holds it until its reply is written, or until the pairing re-check after its answer closes the connection. It releases the slot on every path, a failed read and one refused at its deadline included. A disconnect ends the read (the bullet above), and so releases its slot. The dialer reads this refusal as a busy reply, as it reads an `agents` poll's, and so does a prompt read, which the eight-header-read limit can refuse the same way. The other reads, `agent-pane` and `agent-prompt`, take no slot and have no such limit; they share only that eight-header-read limit.
- A log the host cannot read gets an error reply, never content. Locally, the same failure shows a placeholder (`Failed to read agent.log`) or no denials, which a peer could not tell from the log itself. For the size read, the window read and the denials scan, a log that is missing (ENOENT) or empty stays what it is locally: a null or zero size, the `missing` or `empty` placeholder, zero denials. Any other failure to open, check or read it is refused with `Could not read <file>: <error code>`, for example `Could not read agent.log: EACCES`. The reason names the file and the error code, not the host's path.

**Agent probe.** A remote agent's info panel shows its process lights, its Git Status line and its Paths lines (§11.4) from `agent-probe` (§20.5 says when the dashboard asks). The agent's machine answers with the code its own info panel uses (`readAgentProbe` in `src/peers/agent-reads.ts`). The request names the agent with `repo` and `id` only; nothing in it is a path or a git argument. The reply's fields:
- `lights` holds `cli`, `watchdog` and `tmux` as drawn in the local panel. The CLI light is green when `claude_pid` is alive and started no later than its PID-write time allows. The Watchdog light checks the watchdog's observed PID, preferring `meta.transient.json`'s `watchdog_pid` and its epoch and falling back to `meta.json` when the transient has no valid PID. When known, the CLI and watchdog PIDs are sent as `lights.cliPid` and `lights.watchdogPid`. The watcher samples the tmux sessions and live single-pane launchers together after state detection, which can reap sessions. A failed inventory falls back to the existing session list and omits launcher PIDs. `lights.tmuxPanePid` comes from that inventory. Kernel-sandboxed agents with a valid recorded proxy PID supply it as `lights.proxyPid` and report its liveness as `lights.proxy`. A reply with a valid proxy PID and no boolean proxy light renders a grey proxy dot. After git finishes, the host reads the selected agent's metadata and the tmux inventory from one completed watcher refresh and computes the lights using the local panel's rule (`probeProcessLights` in `src/agent-probe.ts`). The CLI and Watchdog lights use bounded start-time reads (**Process start time** below), and `cli` may be null for the grey unknown state.
- `git` holds `cleanliness`, `head` and `commits`. `cleanliness` is `clean` when `git status --porcelain` prints nothing, `dirty` when it prints anything (staged, unstaged or untracked work), and null while unknown, the grey light. `head` is the worktree's `git rev-parse --short HEAD`, or null when HEAD is unavailable. `commits` is `git rev-list --count <parent>..HEAD`, the parent being `agent/<manager>`, or `main` for an agent with no manager. It is null when git cannot resolve it, for example when the parent's branch no longer exists.
- `paths` holds `allowRead`, `allowWrite` and `deny`, the agent's resolved `meta.paths` (`resolvePathsConfig`: no block is three empty lists), which the panel shows as `Paths ro:`, `Paths rw:` and `Paths deny:`, each list joined with `, ` on one line cut to the panel's width. The reply carries only what the widest panel shows of each line (`pathsProjection` in `src/agent-probe.ts`). For each list the host drops each entry's control and format characters, then keeps at most 32 entries and 1,024 code points of them (separators not counted, the entry that crosses cut), a bound on the work and the size before anything is measured. It cuts the line `<label>: <entries>` to 120 terminal cells, the widest sidebar, its label included, with the renderer's own `truncateToWidth`, so a wide character counts two cells and a combining mark none. What shows after the label is split back into the entries: each entry that shows whole, then the one the cut falls in as its shown part, which can be empty. A cut inside the `, ` between two entries ends the first one with the `,` that shows. So the joined lists are exactly the text the widest panel shows after each label, and a non-empty list keeps at least one entry. A panel of any width up to 120 cells draws the same line from them as from the full lists.

The host's rules:
- **Resolution** is the right-pane reads': only an agent the `agents` reply lists, by exact id and by registered repo name ignoring case. A wrong repo and an unknown agent both get `Agent not found`. A missing or non-string `repo` or `id` gets `Expected repo and agent id`. The worktree is the host's own path for the agent, never a value from the peer.
- **Bounds.** The three git commands are the local probe's, `status` with `--no-optional-locks`. They run at once, each in its own process group, and a stop is the right-pane reads' (**Agent right-pane reads** above): the whole group killed with SIGKILL, git reaped, then up to 2 s for the rest of the group to be gone. The host keeps at most 65,536 bytes of each command's output, and the same of its error output. One byte more stops that command. A `status --porcelain` whose output goes past the bound answers `dirty`: a clean worktree prints nothing, so locally that worktree would show dirty too, unless git then failed, which leaves the local light unknown. Any other command stopped at the bound, a `status` stopped by its error output included, leaves its field null.
- **Process start time.** The CLI and Watchdog lights need a start time only when the PID is alive and has a recorded epoch. The host uses a fresh shared cache entry (60 s) if available. On a miss after git, macOS reads the start time from the kernel. Other platforms use a bounded subprocess in its own process group. A halted read or subprocess output above the bound leaves the CLI light unknown. An unavailable start time keeps a live PID green under the local rule. The watchdog light also keeps a live PID green when the read was halted. Probe observations serve only that reply, so a late result cannot replace a newer local cache entry.
- The probe checks a green Watchdog PID again with signal 0 after the process-start reads settle. If it exited while a read was pending, the reply keeps the observed PID and reports a red light.
- **Deadline.** One 12 s deadline covers the probe, under the requester's 15 s. At the deadline the host stops running commands and skips new process-start reads on cache misses. It then answers with the lights and the git fields that finished, the rest null (`cli` too when its start time was not read), as a local git that fails leaves its field unknown. The deadline never refuses the probe.
- **Disconnect.** The connection's signal halts the probe the same way. The read then throws, the pairing re-check after it fails on the closed connection, and no reply is written.
- **Admission.** The probe holds one of the right-pane reads' slots (`RightPaneReadSlots`, the **Admission** bullet above): 2 per machine and 4 in total, counted with those reads, refused with `busy, try again` at once past either cap, never queued.
- **Pairing.** The probe checks the pairing again after its work, as a right-pane read does (**Allowlist** above).
- No `git diff` runs, so the right-pane reads' `--no-ext-diff --no-textconv` do not apply. Its `git status` still runs an fsmonitor hook that the host's git config names, as the local probe's does, and the bounds above stop it.

The dialer applies the dashboard's startup human-caller decision, opening no stream while it is pending or denies, and then needs the machine paired (`Machine is no longer paired`) and its link connected (`Machine is disconnected`), as the right-pane reads do. It requires `lights` to contain three booleans, with null also allowed for `cli`. The host and dialer keep each optional process PID only when it is a positive signed 32-bit integer. The `git` object requires `cleanliness` (`clean`, `dirty` or null), `head` (1 to 64 hex characters or null) and `commits` (a safe integer from 0 or null). The `paths` object requires all three lists as string arrays. The host sends any other head, count or CLI light as null. An invalid required field fails as `malformed agent-probe reply`. The dialer drops extra keys and cleans and cuts the path lists again by the host's rule above, which leaves lists the host cut as they are. A busy refusal is a busy reply. The timeout is 15 s (`Agent probe request timed out`).

**Disclosure.** The reply shares the agent's CLI, watchdog and tmux liveness, whether its worktree has uncommitted work, its short HEAD hash and the number of its commits since its parent branch. When known, it also shares the recorded CLI PID, the observed watchdog PID, the launcher PID for a live single-pane tmux session and the recorded proxy PID for a kernel-sandboxed agent. The selected agent's reply also shares as much of its read-only, read-write and denied path lists as the widest info panel shows (§20.5). These are paths on the host machine and can name its user's home folder and other folders. The full lists, the sandbox's raw allow rules and its domains never cross.

**Watch log copies.** `ib export-logs` (§12.1.3) copies each machine's `ib watch` log files and its available coordinator turn-state and Telegram name-status files as they are (`src/peers/watch-log-files.ts`, `export-logs.ts`).

Current requesters send `{"op":"watch-log","includeCoordinatorStatus":true}`. The flag adds `system-coordinator-state.json` and `telegram-name-status.json` when they exist. Requests without the flag receive the three watch logs that older requesters understand. Older responders ignore the flag and return their available watch logs. The reply allowlist covers exactly these five file names, each at most once.

- **Responder.** It opens the available files before reading them into memory, so log rotation can land only between two opens. The status files come from the system coordinator home. A total over 8 MiB (8388608 bytes) is refused with `The watch log files total N bytes, over the 8388608-byte limit`. It reads its clock (`now`, epoch ms) after the files and before the header, checks the pairing again, and replies like `agent-diff`: the header `{op:"watch-log", now, version, name, files:[{name, size, sha256}, …]}` (`version` is its `ib` version from package.json, `name` its machine name, §17.1), the bodies in that order, FIN. The reply stream sends at the attachment-body priority, and its write is a transfer to the requester (`watch-log to <name> (<short id>)`). That transfer ends when QUIC has accepted the last write and FIN, with up to a stream window still in flight, so after an ok end the requester still counts as moving bytes for 60 s measured from the end. The responder's own poller keeps its link through the write and that tail (**Slow links** below). Once the reply is written, `watch.log` gets `peer link: wrote the watch log to <name> (<short id>) (N files, X MB)` (MB of 1024² bytes, one decimal); a reply it could not write logs `peer link: sending the watch log to <name> (<short id>) failed`, and a refusal logs `peer link: watch log request from <name> (<short id>) failed: <reason>`. A responder without the op (an older build) answers `unknown op "watch-log"`.
- **Dialer.** `requestWatchLog` uses the poller's live connection, like a pane read. It requires a finite `now` within the range a Date holds (|now| ≤ 8.64e15 ms; any other is `Malformed watch-log header`), a string `version` and `name` (control and format characters stripped), and a declared total of at most 8 MiB. It reads each body with the transfer idle timeout, checks its SHA-256 and requires FIN. There is no overall deadline. From the valid header to its end the copy is a transfer from the peer (`watch-log from <name> (<short id>)`, **Slow links** below), so an agents poll or pane read on the same connection that times out while the copy moves bytes keeps the connection instead of closing it, which would end the copy. It reads this machine's clock just before the request is written, when the header arrives, and when the last byte arrives. A JSON error reply is reported as `the peer replied: <reason>`.
- **From the CLI.** The CLI publishes `{peer, watchLog: true, includeCoordinatorStatus: true}` to the peer outbox (**Message sends** above), the third kind beside sends and lifecycle commands. The watcher passes the opt-in to the peer. Older CLIs omit it and receive only watch logs. It has at most two of these published at a time (`PEER_FETCHES_AT_ONCE`) and publishes the next peer's when one finishes, since `ib watch` runs at most four outbox requests together and fails one it has not claimed within 10 s. The endpoint-owning `ib watch` claims it and runs `PeerService.fetchWatchLog`, which fails with `Machine is no longer paired` once the peer has left `peers.json` and `Machine is disconnected` without a live connection. The startup human-caller decision does not apply: only this outbox reaches it, and the hooks gate the CLI (§12.1.3). The result's output is the copy as JSON with base64 bodies. The CLI waits up to 2 minutes from publication, enough for about 3 MB over a relay at tens of KB/s. Its own failures read `no ib watch holds this machine's peer endpoint`, `ib watch did not take the request within 10 s`, or `no result from ib watch within 120 s`; for the last it writes the claimed request's `timeout` marker, which stops the exchange at its next read. Otherwise it reports the error `ib watch` returned. An `ib watch` on this machine built before this command reads the request as a send and returns `Malformed send header`, so that error from this machine's `ib watch` means it predates the command, and `ib bounce` (§12.1.2) picks up the new build. Ctrl-C stops each pending copy the same way and reports `interrupted`.

**Historical usage scans.** Plain `ib usage scan` runs independently of `ib watch`. Each committed scan, local or peer-requested, then publishes that install's snapshot (**Historical usage snapshots** below), so paired peers always fetch the latest scan. A publication failure after a commit exits with status 1 and reports `publishError` in JSON mode, otherwise `published` carries the scan time. With `--peers`, the command snapshots the endpoint owner's connected-peer list at startup and sends a separate peer-outbox request `{peer, usageScan: true}` for each listed peer. The local scan runs alongside the requests and uses all supplied scan flags. Offline peers are outside the invocation. An unpaired install has an empty peer list even without an endpoint owner. If pairing exists but the connected-peer list is unavailable, the local scan still runs and the peer request fails.

- The owner uses each target's authenticated live link and sends the single-field request `{"op":"usage-scan"}`. The responder checks pairing and runs the ordinary default local scan, then its publication, in a separate process. A second peer-requested scan while one is running receives a busy error. The responder requires the child's receipt, printed after the scan commits and publishes, and a zero exit status, then rechecks pairing before replying `{"op":"usage-scan","ok":true}`. Failures report a generic message in the reply and the exportable watch log. A lost acknowledgement leaves the commit outcome unknown. There is no automatic re-dispatch.
- A dedicated scan queue under the peer outbox lets watch claim scans even when ordinary transfer lanes are busy. A claimed scan releases its dispatch lane while it runs. The local outbox heartbeat keeps the CLI waiting while its watch owns the claim. The wire acknowledgement has no overall scan deadline. A disconnected peer can finish its local scan after the CLI loses the result. The CLI waits for all terminal outcomes, reports each peer by name and ID, and exits with status 1 on any failure or lost result. `--json --peers` adds the peer results to the normal local scan report. After a peer acknowledges its scan, the CLI fetches that peer's snapshot through the same outbox request `ib usage sync` uses. A peer result is `ok` only when both its scan and its fetch succeed, and then carries the fetched `snapshot` scan and fetch times.

**Historical usage snapshots.** Every committed scan and `ib usage sync` publish the last committed local scan from `~/.itsybitsy/usage/index.sqlite` to `published.sqlite` in the same directory. Publication uses locally sourced observations, including verified retained transcripts and standalone sessions. When the index has imported roots, publication reconciles the committed local observations independently so imported counters cannot supplement a local event. The snapshot contains normalized repos, agent types and roles, sessions, events and coverage counts. Repo filters use the committed registry name, with a separate display name. Older rows without a recorded registry name use their saved display name. The snapshot uses opaque keys for path-based identities. Transcript data, prompts, paths and parser state stay in the private index.

- The command asks the endpoint-owning `ib watch` to fetch each paired install through the peer outbox. The authenticated link carries `{"op":"usage-snapshot"}`. The responder opens the last publication and rechecks pairing before offering it. It sends a framed header with format version, length and SHA-256, then the SQLite bytes and FIN. The bulk stream priority and transfer idle timeout apply. Each snapshot can be at most 1 GiB.
- The endpoint owner serializes refreshes per peer and streams the body to a temporary file. It checks length, digest, FIN, the standalone SQLite format, the version, the expected schema and database integrity. It records this install’s fetch time, checks the current pairing, and atomically replaces `usage/peers/<authenticated-install-id>.sqlite`. Cancelling a pull leaves other streams open. Further usage pulls on that link return a busy error until any pending native receive finishes. A failed transfer preserves the last accepted copy and its scan and fetch dates.
- The CLI reports each outcome using the saved peer name and the available scan and fetch times. It returns a failure status if publication or any pull fails. It can publish with no paired peers. A peer can report that it has never published or lacks support without running a scan. Usage readers enumerate caches against the current peer store, so removed peers disappear from subsequent queries. IDs within each dataset are scoped to its install.

**Historical usage dashboard.** `ib usage web [--port <port>] [--unit tokens|usd]` prints the URL of a read-only Bun server bound to `127.0.0.1`. The URL fragment supplies a per-launch token that the browser sends with its data queries. The server checks the loopback host and the token before serving usage data. The dashboard works with `ib watch` closed. Each query projects the last committed scan in memory and reads the last accepted snapshot of each currently paired install, including offline peers. Machine keys use the local origin or authenticated peer ID. The machine filter lists every currently paired install, marking one without an accepted snapshot `(no snapshot)`, and the page names each source missing from the totals with the command that would supply it. Repo filters group by case-insensitive registry name and keep display names and origin-specific repo identities in the session results.

Start and end dates include the full calendar day in the displayed IANA timezone, which defaults to `America/Chicago`. The chart, breakdown, totals and session rows use matching events, even for sessions that began before the date range. The chart and its value table group dated events by day, week or month in that timezone, or into one total period (`interval=day|week|month|total`, default `day`). Weeks start on Monday, and each period is keyed by its first calendar day. A date filter that starts or ends inside a week or month limits that period to the filtered days. The interval changes only the chart grouping. A `split` dimension (any filter dimension, none by default) draws one bar per value within each period, and its value table lists each period and value. The series are ordered by dated input plus output in the selected unit. With more than 8 values, the 7 largest keep their own bars and "Other" combines the rest. A split chart scrolls sideways when its bars would be too narrow. Interval and split change only the chart and its value table. Totals, breakdown and session rows stay the same. The filters also cover harness, observed model and provider, recorded agent type, operational role, repo, machine and ownership. Each takes any number of values, sent as repeated query parameters. An event matches a filter when it has any of its values, and must match every filter. A split charts only the values that have matching events. Events with unknown dates have their own totals and stay visible when a date range is selected. Sessions without events appear in all-history coverage. The dashboard preserves measured zero and missing values, marks partial input and output totals, and shows cache and reasoning as included breakdowns. Scan and fetch timestamps accompany indexed coverage for each source. Scan and sync remain explicit CLI operations.

**Costs.** The dashboard shows either tokens or list-price US dollars (`unit=tokens|usd`, default `tokens`). `ib usage web --unit usd` prints a URL that opens in dollars. The page's Tokens/Dollars toggle and its U key switch the unit and keep the applied filters, the filter form's Reset keeps it, and the address keeps it for a reload. Each event is priced by its observed model from the hard-coded table in `src/usage/pricing.ts`, which holds standard-tier list prices in dollars per million tokens for input, output, cache reads and cache writes, and the date they were checked. Normalized input already includes cache reads and writes, so the uncached remainder is billed at the input rate and each cache counter at its own rate; output, which includes reasoning, is billed at the output rate. A model with a long-context tier bills a whole request whose input is above its threshold at that tier's rates. Anthropic cache writes use the 5-minute rate, because events do not record the cache duration. Dated snapshots, effort suffixes and the `[1m]` marker share their base model's price, an unlisted model never borrows another's, and models served by a local provider (LM Studio, Ollama) cost nothing. An event with counters whose model has no price stays out of dollar totals and marks them partial, and the page lists those models with their event counts. Every bucket carries both its token counters and its cost. The unit changes only what the page shows and the order of the breakdown and the split series; totals and session rows stay the same.

**Remote starts.** After checking the allowlist, the receiver validates and matches the requested registry name against its current registrations, ignoring case. It then checks that the type exists, is spawnable and differs from both `repo-coordinator` and `system-coordinator`. It validates the optional name with the local agent-name validator and requires nonblank prompt text within 256 KB. The size cap includes the entire encoded request. The optional `autoRetire`, sent by a scheduled start (§21.2), must be a boolean. It re-reads the pairing for the authenticated peer id immediately before calling `newAgent(repo.path, prompt, { type, name, autoRetire })` with the local spawn defaults; a request without `autoRetire` passes none. A successful spawn logs one line to `watch.log`, and shows `<peer> started agent <id> in <repo>`. A validation or spawn failure returns the error and logs the refusal.

**Remote starts with attachments.** A start that carries files uses the `send` framing (`requestNewAgent` with the files and an outgoing transfer, `PeerService.startRemoteAgent(peer, request, transfer)`): the length-prefixed `new-agent` header, the exact-length bodies from the numbered staged files, then FIN. A start without files keeps the JSON request. The header parser accepts only `op`, `repo`, `type`, `name`, `prompt`, `autoRetire` and `files`, requires string fields (`autoRetire` a boolean) and at least one file, and applies the send's file checks: each entry's name, size, SHA-256 and spellings, at most 16 spellings per file and 256 overall, and no spelling claimed by two files. The receiver (`acceptRemoteAgentWithFiles` in `new-agent.ts`) then works in this order:

1. It re-reads the pairing, then runs every check of a JSON start above (registered repo, spawnable non-coordinator type, valid name, nonblank prompt within 256 KB, boolean `autoRetire`) before reading any body, so a refused start costs no transfer.
2. It receives the bodies through the same receiver as message sends (`receive-attachments.ts`): the live `peering.attachments` limits, the busy rule shared with sends (one transfer per peer, two in total), the `/tmp` reservation, the private partial under `incoming/`, each digest and FIN. A failure removes the partial and spawns nothing.
3. It re-reads the pairing, commits the snapshot to `/tmp/itsybitsy-attachments-<uuid>` by rename, and writes the files-received signal on the reply stream: one newline byte (`NEW_AGENT_FILES_RECEIVED` in `peer-link.ts`).
4. It calls `newAgent` with the prompt rewritten as a send's message is: each spelling becomes the receiver's path and the mapping is appended, with the same 64 KiB index and 1 MiB caps.

The 25-second responder deadline covers the spawn only: it starts once the signal is written. The transfer before it has the send's 60-second idle deadline on each stream operation. A spawn that fails, even after the deadline reply, or a signal that cannot be written, removes the committed snapshot, since nothing refers to it. A spawn still pending at the deadline keeps it. The dialer's 30-second deadline starts when it reads the signal, not at FIN: QUIC accepts body bytes before they are delivered, so up to a stream window of them (about 1.25 MB, tens of seconds on a slow link, **Slow links** below) is still in flight at FIN, and a deadline from FIN could fire before the receiver begins the spawn. Between FIN and the signal the dialer has the send's 60-second idle deadline only. No reply is read before the signal, so nothing renews it: the bytes still in flight at FIN and the commit must finish within 60 s of FIN, as a send's do before its acknowledgement. Below about 21 KB/s with a full window in flight, the start still ends with an unknown outcome. The reply JSON follows the signal and carries the spawn's id or error as before; a newline is JSON whitespace, so it parses unchanged. A failure before the files are received replies without the signal. After FIN, a timeout or a lost reply reports `Remote start outcome unknown. Check the peer for the agent.` Error replies keep a limit refusal's machine and setting, as for sends. While it receives, the start shows in the receiving dashboard like an inbound send (`<peer> → new agent in <repo>` with its byte count, §20.5): Ctrl-T and Esc cancel it until commit, and shutdown aborts it. A success logs and shows `<peer> started agent <id> in <repo> (N files, X MB)`. A failure logs `peer link: new-agent from <peer id> failed: <reason>`.

A human initiates the request from the New Agent dialog. At dashboard startup, remote starts require interactive input and output terminals, an unset `TMUX`, a complete parent chain to PID 1 with no Claude, Codex or agy CLI, and an explicit no-agent result from caller attribution. Dashboard and coordinator caller scans skip missing, unreadable or malformed agent records, including invalid CLI PID fields. They also skip registered repos that are missing or inaccessible (EPERM or EACCES). Each skipped path and reason is logged once per process to `watch.log`. A malformed registry, ambiguous caller, or failed identity check for an ancestral PID still prevents verification. An indeterminate check disables remote starts for this dashboard and the form displays the reason. The dashboard gate provides defense in depth because a process that can read `~/.itsybitsy/peer/secret.key` can bypass it, so the security boundary is the kernel sandbox protecting `~/.itsybitsy/peer/`. On submission, the sender checks its pairing record and uses the connected peer’s trusted link. After 25 seconds the responder returns an “outcome unknown” error if the result is still pending. The sender’s deadline is 30 seconds (for a start with attachments, both count from the files-received signal: the responder's from writing it, the sender's from reading it, above). On timeout the sender tears down the request stream and asks the user to check the peer for the agent, since startup may have succeeded. A teardown still pending after its grace period closes the connection. The request is sent once. The receiver’s ordinary spawn gates, metadata and watchdog apply. The CLI and agent hook gates keep their existing command surface (§12.1.3).

**Remote lifecycle commands.** A human can merge, retire, resume or rehire an agent on a paired machine, and pause one from the dashboard (the CLI has no pause command). The dashboard uses its remote-start caller decision. The CLI applies the same check in the invoking terminal outside tmux before publishing to the existing peer outbox. Agents and unverifiable callers receive the action’s refusal. Each request uses the shared peer exchange and stream teardown. A merge waits up to two minutes, and the other commands wait up to 30 seconds. A timeout or a dropped link after request FIN reports `outcome unknown — check <machine>`. Once the receiver has accepted a request, its action runs to completion there, as the local command does: every lifecycle action, `nickname`, `nuke` and `reassign` included (**Remote nickname, nuke and reassign** below). The requester's timeout and a dropped link end only the requester's wait, which is why they report the unknown outcome; the receiver has no deadline, cancellation or admission limit of its own for these actions, since stopping a nuke or a reassign halfway would leave the agent half torn down. Ctrl-C withdraws an unclaimed CLI request and reports `cancelled before sending`. After claim it reports the unknown outcome and names the machine to check.

The CLI accepts `<machine>/<agent>` and `<machine>/<repo>/<agent>`. Active targets use the same qualified-address resolution as sends. For `ib rehire <machine>/<agent>`, the receiving machine searches its registry and archives for the id or nickname. Supplying a repo limits the search to that registration. For an ambiguous archive nickname, the receiver returns the candidate repos and ids, and the CLI displays each as an address with the peer's clean name (`laptop-b/<repo>/<id>`, §17.1 **Clean names**). Every machine name the CLI prints for a remote lifecycle command is that clean name: its success line `<machine> retired <id>` (merged, resumed, rehired), `<machine> is disconnected` and `outcome unknown — check <machine>`. The dashboard's notices for the same commands, errors included, use the peer's stored (display) name. The row disappears after retirement and returns after rehire. The receiver resolves each target locally, checks pairing again, and invokes its normal lifecycle command. Before a pause it reads the agent's live state, without reaping, so pausing an agent that is already stopped fails as it does locally. Merge accepts the local keep option and returns its command output, including “Nothing to merge” when the branch is current. Force has its usual CLI meaning. A successful mutation displays and logs `<peer> merged|retired|resumed|paused|rehired <id> in <repo>` on the receiving machine.

For a merge requested by a paired dashboard, the receiving machine completes the closing or `--keep` lifecycle and replies with the merge result and any cleanup warnings. When its `merge.pushAfterMerge` setting (§3.4 step 4) scheduled a push, it sends the requesting dashboard a separate outcome for that request. If the commits landed and cleanup failed, a `cleanupError` in a push-pending reply makes that error visible while the requester waits for the publication outcome. The dashboard sends a per-request `pushToken`. A `pushPending` reply means the requester should expect a separate `merge-push` message carrying the token, repo, agent ID and push outcome on the trusted peer link. The requester associates it with the peer and merge it requested, including when a fast push finishes before the merge reply arrives. A failed push raises a separate alert with the remote error and the command to retry on the merge host. The requester records the failure in its Errors pane. If the connection drops or the result expires while the push is pending, the requester reports that the outcome is unavailable. A CLI request waits for its push report and retry instructions on the receiving machine.

Only a successful push notification for a dashboard merge triggers the requesting dashboard’s automatic `ib pull` (§9.3). It pulls its own repo registered under the same name (ignoring case) if that repo has remotes and no other repo here has that name (ignoring case). A bare merge reply, skipped push, failed push, and CLI merge do not trigger a pull. The requester reports local merge completion and any cleanup warnings independently of the push and pull. Automatic pulls for the same local repo run one at a time, together with the pull `o` and `O` run for a missing merge base (**Remote agent diffs** above), which has the same conditions. Both run git without prompts, since nobody can answer one on the dashboard's terminal: `GIT_TERMINAL_PROMPT=0`, an empty `GIT_ASKPASS` (so git runs no askpass program, from `GIT_ASKPASS`, `core.askPass` or `SSH_ASKPASS`), `GCM_INTERACTIVE=false` (Git Credential Manager uses what it has cached and opens no sign-in), and ssh in batch mode (`-o BatchMode=yes` appended to the user's `GIT_SSH_COMMAND`, else to the `core.sshCommand` the repo's checkout sees, its own config included, else plain `ssh`; a `GIT_SSH` is left alone). Credential helpers and the SSH agent still answer; a prompt fails the fetch instead, and the pull reports it. Each `git fetch` runs in its own process group and is stopped after 60 seconds, with everything it started (SIGTERM to the group, so git removes its lock files; then, once the group is empty or two seconds have passed, SIGKILL for any member left, such as an ssh wrapper that outlived git), and that remote's entry reads `✗ <remote>: git fetch <remote> timed out after 60 s`, so a remote that stops answering cannot hold the pull, or `o` and `O` waiting on it, for good. Quitting `ib watch` (Ctrl+C or `ib bounce`) stops a running fetch the same way before it exits, and starts no other, so a queued pull changes nothing; that entry reads `✗ <remote>: git fetch <remote> stopped: ib watch is quitting`. A pull already past its fetch gets up to five seconds to finish its local steps, so a conflicted rebase normally gets its abort; one still running when the five seconds end is left as it is. A hangup (the terminal closed) or a SIGTERM exits without that quit; a running fetch's process group then gets SIGTERM as the process exits, before the terminal's exit drain. Unlike Clone here, they keep every transport, since a registered repo's remotes are the user's own. While the pull runs, the notice is `<peer>/<repo>/<id> merged` and the row's pending command in the header reads `pull <repo>…`. Then the notice becomes `<peer>/<repo>/<id> merged · <report>`. `<report>` is a short form of `ib pull`'s result. After a pull that worked it is each `✓` remote's status line, plus, under `pulled <branch>` (a fast-forward), git's first detail line: `✓ origin: pulled main · Updating <a>..<b>`, or `· Already up to date.` when the pull brought nothing. A `rebased <branch> onto <remote>/<branch>` line stands alone, and `Fast-forward`, the diffstat and a rebase's output stay out. After a failed pull it is each `✗` remote's whole entry first, then each `✓` remote's status line alone, then any error, so the reason follows `pull failed:` and stays in view at the narrowest layout. Each line of git's output is kept as a terminal would end up showing it: a `\r\n` (ssh ends its error lines that way) is a plain line end, and any other carriage return keeps only the text after the line's last one, since a rebase prints its progress as `Rebasing (1/3)\r…` even on a pipe. A failed pull (uncommitted changes, `main` not checked out, a failed fetch or an aborted rebase, exactly as `ib pull` reports them) makes it a red alert, `… merged · pull failed: <report>`. The merge stays done either way. `watch.log` gets `[peers] ib pull <path> after <peer>/<repo>/<id> merged succeeded|failed: <report>` with the whole report, git's detail lines included (carriage returns handled as above), on one line.

**Remote nickname, nuke and reassign (plan Phase 10).** A paired dashboard can nickname (`N`), nuke (`!`) and reassign (`r`) one of this machine's agents, with the local dialogs and notices (§20.5). They are three more `action`s of `lifecycle`, so they use what the commands above use: the dashboard's remote-start caller decision, worded per action by the lifecycle wording (`Only a human can nuke an agent on another machine`), the pairing and the connected link, the shared exchange with the 30-second deadline, and `outcome unknown — check <machine>` for a timeout or a reply lost after FIN. The receiver resolves the agent as for the other actions (a registry name registered exactly once, ignoring case; the exact id among that repo's active agents), refuses a coordinator (`Remote coordinators are read-only`), re-reads the pairing immediately before the change, and then runs its local command: `renameAgent` (what `ib nickname` and the local `N` run, with its full validation and global collision checks), `nukeAgent` (§1.8) or `reassignAgent` (§8.7). A success logs and notices `<peer> nicknamed|nuked|reassigned <id> in <repo>`; a refusal replies with the command's error, logged as for the other actions. The reply's `output` is what the other actions send: for a nuke, its teardown warnings, which the requesting dashboard shows in the cleanup-warnings dialog as a local nuke does.

- **Fields.** `nickname` requires `nickname`: a string of at most 128 characters without control or format characters, or JSON null to clear it; `renameAgent` checks the rest. `reassign` requires `manager`: a valid agent id of at most 128 characters, or JSON null to make the agent a root. `nuke` takes neither. Each of the two fields is refused on any other action, as are `keep` and `checkOnly` off a merge and `force` on these three (it is the CLI's, and the CLI has none of them). Every field is checked before the registry is read.
- **Revalidation.** Immediately before `reassignAgent`, the receiver re-reads that repo's agents directory (no process is started) and refuses unless the agent is still active and not a coordinator and the chosen manager is one its own picker would offer now (§8.7: same repo, not the agent itself, not a descendant by the `meta.manager` chain through hidden repo coordinators with the cycle guard, not `meta.worker`, not archived, and not a coordinator). The refusals are `reassignAgent`'s own words where it has them (`Circular dependency: '<manager>' is a descendant of '<id>'`, `Cannot reassign to worker agent '<manager>'`, `New manager '<manager>' not found`, `Cannot reassign agent to itself`), else `Cannot reassign to coordinator '<manager>'`. So a parent that changed while the requester's picker was open is refused, never written. Then the pairing is re-read and `reassignAgent` runs its own checks.
- **Candidates.** `reassign-candidates` answers with the ids the receiver's own `r` picker offers the agent, in the picker's order. It is memory only: the agent is resolved among the agents the `agents` reply lists (`watcher.lastDetectedAgents`) by its exact id in the repo of that registry name (registered exactly once, ignoring case), a coordinator is refused, and the candidates come from the picker's one rule (`reassignExclusion`, shared with the local picker) over the Agents tree's rows of the same refresh, which hold the agents in the picker's order and no hidden repo coordinator. Only agents the `agents` reply lists are offered, and only ids a `reassign` can carry. The rule is linear in the agents, local picker included: one pass decides every candidate, each agent's manager looked up at most once, so a chain of thousands of agents takes milliseconds, and the cap below applies to work already bounded. It holds one of the right-pane reads' slots (**Admission** under **Agent right-pane reads** above): past either cap it is refused at once with `busy, try again`, before anything is computed, and the dialer reads that as a busy reply, which the dashboard shows as the notice, as `o` and `O` show theirs. It needs no pairing re-check after its synchronous answer; the check before it covers it. The request is JSON under the 4096-byte cap of every op but `new-agent`, and the dialer refuses a longer one before writing it. The receiver requires a stored registry name without control or format characters and a valid agent id, so a path is refused, and replies `Repo is not uniquely registered on this machine`, `Agent not found: <id>` or `Remote coordinators are read-only`; a repo with more than 4096 candidates is refused. The dialer applies the caller decision in the reassign's words, needs the pairing and the connected link, and waits 15 s (`Reassign candidates request timed out`); a timeout or a lost reply is a failure, since a read changes nothing. It accepts at most 4096 candidates, each a valid agent id of at most 128 characters, and treats anything else as a malformed reply. An error reply's reason is cleaned to one line of at most 80 characters. A failure logs `peer link: reassign-candidates from <short id> failed: <reason>`.
- **Not from the CLI.** The CLI has no remote form of these three. The peer-outbox handoff (**Message sends** above), which skips the dashboard's caller decision, refuses a request with any of them before anything is sent (`Remote <action> runs only from the ib watch dashboard`), and so does the service for a handoff; `nuke` stays a user-only command (§1.8).
- **Disclosure.** A paired machine learns whether an agent with that id exists in that repo and whether it is a coordinator. With `nickname` it can set or clear the agent's nickname, and a collision's refusal names the agent of this machine (in any repo) that holds the nickname. With `nuke` it can tear down the agent and every agent whose `meta.manager` chain reaches it, beyond recovery (§1.8). With `reassign` it can change the agent's manager, which sends the reassign notices to the agent and its old and new managers. `reassign-candidates` tells it which of the agents the `agents` reply already lists its picker offers the agent, and so which of them are workers. That is within the trust pairing already grants: a paired machine can already retire and merge these agents and attach a terminal to them (**Remote terminal** below).

**Moving agents (check only).** `ib move <agent> <machine> --check` checks whether an agent can move between this machine and a paired one, in either direction (`src/peers/cli-move.ts`, `src/peers/move-check.ts`). A move will retire the agent on the machine that has it, carry its retirement archive (§1.7), its retained commits and the Claude session a rehire resumes (`session_id`) to the other machine, and rehire it there (§1.7.1). The commits travel as a git bundle over the trusted link, holding every commit the other machine lacks (`src/peers/move-commits.ts`): nothing is pushed or pulled, and no branch is left on a remote. There the agent gets that repo's tmux session name and that machine's queue key (`<machine>/<repo>/<id>`, §4.1.1), since both name where it runs. It also gets a sandbox policy derived again from that machine's agent types, as `ib sandbox refresh` derives it (SPEC-SANDBOX.md §5.6), because the frozen `sandbox` and `paths` blocks name this machine's paths. Moving the agent itself does not exist yet. `ib move` takes `--check`, which changes nothing on either machine, or `--commits`, which also carries the agent's commits (**Carrying commits** below). Without one of them it refuses before reading anything (`ib move only checks a move, or carries an agent's commits, so far: add --check to see whether <agent> can move to <machine>, or --commits to carry its commits there`).

- **Caller.** Human-only. The agent-path hook denies `ib move` to every agent, @system included (`Access denied: 'ib move' is a user-only command …`). The CLI applies the remote lifecycle commands' caller decision before it reads any address: a human whose stdin and stdout are both terminals, outside tmux, not run under an agent's CLI process and not in an agent's worktree, with its refusals worded for a move (`Remote move is disabled inside tmux. Use a terminal outside tmux.`). Piping its output is refused too.
- **Ends.** `<machine>`, where the agent would go, is checked first: this machine's name or exactly one paired machine's, compared in clean form (§17.1; `Unknown machine: <machine>`, `Ambiguous machine: <machine>`, which a paired machine sharing this machine's clean name also gets). `<agent>` resolves as the address of `ib retire` does (§12.3.1): an agent on this machine (`@<repo>/<agent>` and `<this machine>/…` included), or `<machine>/<agent>` or `<machine>/<repo>/<agent>` among the agents a paired machine last reported. Before such an address is resolved, its machine must be paired (`Unknown machine: <machine>`, `Ambiguous machine: <machine>`) and this machine's `ib watch` must hold the peer endpoint (`Moving agents needs ib watch running on this machine`). A paired machine missing from the agents last reported is `<machine> is disconnected`. A bare name whose only match is one remote agent is refused with `<agent> is on another machine: name it as <machine>/<agent>`. Several matches keep the resolver's own refusal and its suggested addresses. A local address the lookup does not find is `The metadata of <id> could not be read` when an agent directory named exactly its id is in a repo the lookup searched, by its rule for each address form. A name that differs only in case is not taken for it. One end must be this machine (`One end of a move must be this machine (<name>)`), and the two ends must differ (`<id> is already on <machine>`). After `--` every word is an operand, for a machine whose clean name starts with `-`; a `-h` or `--help` there is one too, not a request for help. These refusals send nothing.
- **Halves.** The machine that has the agent runs the source half. The machine that would receive it runs the target half, on the facts the source half reports: `id`, `nickname`, `agentType`, `repo` (the registry name), `base` and `history`. `base` is the merge base of the agent's branch (`refs/heads/agent/<id>`, what a carry bundles, not the worktree's HEAD), asked in the registered checkout where a carry builds its bundle, with `main`, or with `master` only when git lists no `main`, and null when it is not found. `history` samples the merge base's first-parent line at distances 1, 2, 4, … up to 1024 commits behind it, newest first, plus the line's root when the line ends within that reach (`sampleBaseHistory`; empty without a base). An ib from before bundles sends no `history`: a check then looks for its merge base alone, and a carry names that ib (**Carrying commits** below). This machine runs its own half under the receiver's 20-second deadline (**Output** below). The paired machine runs the other half through `move-check` (below), which the CLI hands to this machine's `ib watch` through the peer outbox, after checking that a watch holds the peer endpoint (`Moving agents needs ib watch running on this machine`). When this machine has the agent, its half runs first and the target request carries its facts. When the paired machine has it, the source request goes first and this machine checks the facts the reply carries. The target half runs whenever the source half describes the agent, problems or not. A source half describes no agent, and ends the check, when the agent's `meta.json` could not be read (`The metadata of <id> could not be read`) or when its repo is not the one registered under its registry name (`The repo of <id> is not registered on this machine`). The lookup can name a repo by its folder alone when it is not registered; this check keeps such an agent from being described by a name that is not its registration. A paired machine's source lookup can also fail outright (**Wire** below). Every git command of the check runs with lazy fetching, optional locks and fsmonitor off (`MOVE_CHECK_GIT_ENV`), so it fetches nothing, writes no index and starts no daemon. An unreadable repo registry reads as no registrations, so the check fails as for an unregistered repo.
- **Source checks.** Each failed check is a problem, in this order:
  - a coordinator (`Coordinators cannot move`);
  - a CLI other than Claude (`Only Claude agents can move; <id> runs <cli>`, or `an unknown CLI`);
  - no worktree of its own (`Agents without their own worktree cannot move`). Such an agent skips the retirement, transcript and merge-base checks below;
  - a saved model, other than empty or `"null"`, that resume would refuse because it is not `<cli>:<model>` (`<id> would not resume: its saved model <model> is not <cli>:<model>`; a legacy `sonnet` is one). A move keeps the model;
  - no agent type (`<id> has no agent type: a move derives its sandbox policy from its type`);
  - a retirement that could not start, by retirement's own checks, the first failure reported (`<id> cannot be retired: <reason>`). Those checks are an unfinished retirement's recovery state in the agent directory (`an unfinished retirement left its recovery state; resolve it first`), then a copied file that is not a regular file (`retirementFileProblem` in `src/agent-lifecycle.ts`, in retirement's words), then the walk of non-ignored untracked entries (`visitRetirementUntracked`, which retirement itself runs). The copied files are `meta.json`, which must be there, and `agent.log`, `prompt.txt`, `start.sh`, `exit-check.sh` and either `settings.local.json` when they are there; a settings file shared through a link is one that fails. The walk refuses a name that is not UTF-8, an unsafe relative path, and a path or symlink whose target leads out of the worktree (compared as paths, not resolved). The check's walk also refuses an entry that is neither a file nor a symlink (`unsupported untracked file type: <path>`) and a file it cannot open for reading (`untracked file cannot be read: <path>`), which retirement's copy would fail on. It refuses a symlink to an absolute path too (`untracked symlink has an absolute target: <path>`), as a portability rule: retirement keeps the link as it is, and the link points into this machine's checkout, so a rehire at another path refuses it (one at the identical path would accept it). Paths are relative to the worktree, and any other walk failure is `its untracked files could not be listed`. Tracked changes are not checked: comparing their contents runs the repo's clean filters (Git LFS's among them), which write. These are the retirement preconditions the check can see without changing anything; a retirement can still fail for other reasons, its tracked diff among them;
  - a Claude transcript of the session a rehire resumes (`session_id`) that is not in the folders the archive builds for the checkout (`The Claude session of <id> was not found on this machine`) or does not open through the archive's pinned open (`The Claude session of <id> could not be read on this machine`; `findClaudeTranscript` and `withTranscriptSource` in `src/agent-transcript.ts`). After `/clear` the hook reports a newer session, and the archive copies that one when it finds it (§1.7). The check looks for the resumed one instead, and a move must carry that one even when the archive holds the other;
  - an agent directory of the repo that could not be read (`Could not read every agent of <repo>`);
  - active agents of the repo that name the agent as their `meta.manager` (`<id> manages <ids>: merge, retire or reassign them first`, the ids sorted; `it` for one);
  - no merge base (`Could not find the agent's merge base with main`). Branches git cannot list count as none.

  A manager is a warning, `<id> would no longer be managed by <manager>`, because a manager is always on the agent's own machine.
- **Target checks.** The repo must be registered exactly once under that registry name, ignoring case. An unregistered (`Repo <repo> is not registered`) or twice-registered (`Repo <repo> is registered more than once`) repo is the only problem reported, since the other checks need the repo. Then each of the following is a problem, in this order:
  - an agent type that does not load here with its `inherits:` chain, whether missing, unreadable or circular (`Agent type <type> could not be loaded here, with its inherits chain`). The type need not be spawnable, since a rehire resumes the agent. The type, merged with the `_all` and `_non_coordinator` layers as `ib sandbox refresh` merges them (`mergeSandboxLayerConfigs`), decides whether the agent gets the sandbox here. When it does, a machine that cannot run a sandbox is a problem too, as the launcher decides it without launching anything (`This machine cannot run the sandbox of <id>: Seatbelt requires macOS (this machine is <platform>)`, or `…: sandbox-exec was not found`);
  - an agent directory that could not be read, or whose record is a placeholder (an unreadable `meta.json`): in the repo (`Could not read every agent of <repo>`), or else in any other repo here (`Could not read every agent on this machine`), since the nickname checks span every repo. A directory created moments ago with no record and no spawn in progress is skipped by the reader and not counted; one whose spawn is in progress is a placeholder and counts;
  - an active agent with the id in that repo (`An agent <id> is already active in <repo>`), or else an agent directory with that name (`The agent directory <id> already exists in <repo>`; `Could not read the agents directory of <repo>` when it cannot be looked up);
  - an active agent here whose nickname is the id (`Agent id <id> is the nickname of <agent>`);
  - an `agent/<id>` branch (`Branch agent/<id> already exists in <repo>`), or a branch named `agent` or below `agent/<id>/` (`Branch <name> in <repo> stops creating agent/<id>`), which stop the `git worktree add -b agent/<id>` of a rehire (`Could not read the branches of <repo>` when git cannot list them). The check refuses an existing `agent/<id>` branch even where an ordinary rehire would replace it (one checked out nowhere at the archived HEAD): that rule is the move check's own. Names are compared exactly: whether a branch that differs only in case also stops a rehire depends on the volume and on whether git has packed that ref, which the check does not model;
  - a repository id that cannot be read (`Could not read the repository id of <repo>`). The check reads the id and never assigns one (`storedRepoId`);
  - no `tmux` on the PATH (`tmux was not found on this machine's PATH`), whether or not the repo has had an agent here;
  - with `tmux` there and a repository id, a live tmux session with the name the agent would get here (`A tmux session for <id> is already running`), or a probe that fails for any reason but no such session, no tmux server or no socket file, as the tmux poller reads them (`Could not ask tmux whether <id> has a session here`). A socket it may not open is such a failure. A repo with no id yet has had no agent here and is not probed;
  - the queue directory of the key the agent would get here, already there or unreadable (`The message queue <key> is already reserved here`, `Could not read the message queue <key>`), or a key that cannot be made (`Could not find the message queue <id> would get here`);
  - with a merge base, none of it and its sampled history in the repo (`<repo> here has none of the agent's recent history (its merge base <short> and the commits sampled behind it): pull <repo> first`). Each is looked up as that very commit, newest first (`newestSharedCommit`): `git rev-parse --verify --quiet --end-of-options <id>` must print the id itself (not a longer one it abbreviates) and `git cat-file -t <id>` must say `commit` (not a tag naming one), with lazy fetching off so a partial clone fetches none of them. A shallow clone is a warning (`<repo> here is a shallow clone: a move can need commits older than its history (deepen it with git fetch --unshallow)`): a bundle can also start from older commits, such as the fork point of a branch the agent merged, which it may lack, and the carry then fails at `git bundle verify`. A merge base the repo lacks while it has a sampled commit is no problem: a move carries the merge base and the commits after the newest sampled one it has. That is a warning (`<repo> here lacks the agent's merge base <short>: a move carries it, with the commits after <short>`).

  The receiving repo's own checkout hooks and filters run in rehire's `git worktree add`, not in the check, so one that fails there (a hook that calls an uninstalled Git LFS) can still stop a move the check passed.

  A nickname that is another agent's id or nickname here is a warning (`Nickname <nickname> is used by <agent>; the moved agent would have none`), as for a rehire. So is `claude` missing from the PATH of the process that checks (`claude was not found on this machine's PATH`), since the agent's launch finds it on its tmux shell's PATH, which can differ.
- **Output.** With no problems the check prints `<id> can move from <from> to <to>` on stdout and exits 0. Otherwise it exits 1 and prints `<id> cannot move from <from> to <to>:` on stderr, then each problem as `  <machine>: <problem>`. Warnings follow on stderr as `Warning: <machine>: <text>`. A paired machine's half that could not be read is a problem on that machine with the reason. The reason can be a disconnected or unpaired machine, a timeout, an older ib, a refusal, or a malformed result (`Malformed move-check result` when this machine's `ib watch` hands back one, `Malformed move-check reply` on the wire). Failures of this machine's own `ib watch` end the check under no machine's name: `Moving agents needs ib watch running on this machine`, `ib watch did not take the request within 10 s`, and `ib watch stopped during the move check` (it stopped, or stopped serving the peer endpoint, while it held the request). A watch started before move checks existed refuses the handoff: `This machine's ib watch predates move checks: restart ib watch here`. This machine's half has the receiver's 20-second deadline: a git or tmux that does not return (a wedged tmux server) ends it as a problem on this machine (`Move check took longer than 20 s`). Ctrl-C at any point stops this machine's git and tmux, prints `Move check cancelled` and exits 130. It waits up to 2 s for the check to wind down, so the handoff can withdraw its request or mark it cancelled, and no longer for a file read still running.
- **Wire.** `move-check` is a JSON request under the 4096-byte cap of every op but `new-agent`. It is `{op, role: "source", repo, id}` (a stored registry name and a valid agent id of at most 255 characters, the longest file name) or `{op, role: "target", agent}`. The facts in `agent` are `id` and `repo` (required, checked as a source request's), `nickname` (null or one line of at most 255 characters), `agentType` (null or one line of at most 255 characters without `/`), `base` (null or 40 or 64 lowercase hex digits) and `history` (at most 11 such commit ids, none without a base). A request that carries a field of the other role is refused; other fields are ignored. Every field is checked before anything is read. For a source request the receiver resolves the exact id in the one repo registered under that name. It refuses with `Repo is not uniquely registered on this machine`, `The metadata of <id> could not be read` (an agent directory named exactly the id is there), `Could not read every agent of <repo>`, or `Agent not found: <id>`. It runs its half under its own 20-second deadline (`Move check took longer than 20 s`) and the connection's life. Either one ending stops its git and tmux, and the answer does not wait for anything still running: at the deadline it is the error reply, and once the connection closed it is nothing. It re-reads the pairing after its half (**Allowlist** above). It replies `{op: "move-check", problems, warnings}`, plus `agent` for a source request (the facts of the agent asked about, or null with at least one problem) and `shared` for a target request (the commit a bundle would start from, or null; an ib from before bundles sends none, which a carry reads as that ib's). Each list holds at most 32 lines, each cleaned to one line of at most 300 characters. An error reply's reason is cleaned as every op's is (one line of at most 80 characters). Its refusals and problems name no path of the receiving machine. A failure logs `peer link: move-check from <short id> failed: <reason>`. A success is logged only when slow, as every op's is (**Connection log lines** below). The dialer waits 30 s (`Move check on <machine> timed out`), and a timeout is a failure, since a check changes nothing. Its deadline ends the wait the way Ctrl-C does, and so does a requester found gone before FIN (the CLI exited), so none of them closes the connection. A cancel before FIN resets the request's sending side; either way the stream is left to settle on its own: the receiver's half ends within its deadline, but its pairing re-check, its reply's write and the reply's delivery come after it. The dialer reads `unknown op "move-check"` as `<machine> runs an ib without move checks; update ib there`. Any other error reply is a refusal with its reason. A reply without `op: "move-check"`, or that is not an answer to its own request, is `Malformed move-check reply`. A target reply carries no `agent`, and a source reply's facts have exactly the requested id and the requested repo, ignoring case. Invalid JSON and an oversized reply fail as for every op. In the peer outbox, the CLI's request must be claimed by `ib watch` within 10 s (`ib watch did not take the request within 10 s`). Once claimed, it has until 45 s after its publication (`no move check result from <machine>`). At either cutoff the CLI withdraws the request when it can, and still takes a result published at the last moment. A claim whose `ib watch` stopped before answering gets `ib watch stopped during the move check` from the next watch's recovery, when its request can be read, not the unknown outcome a send or lifecycle command gets. That needs a watch to recover it before the CLI's cutoff; otherwise the CLI reports `no move check result from <machine>` under the paired machine's name. A cancelled claim is removed without a result.
- **Disclosure.** For an agent of a registered repo it names, a paired machine learns: whether the agent exists, its nickname, type, CLI and manager, whether it has its own worktree and an agent type, the ids of the agents it manages, whether resume would accept its saved model, whether its Claude session is on this machine, whether a retirement could start (with the worktree-relative path of an untracked file that stops it), its merge-base commit and commits sampled behind it. A target request needs no agent of the requester's. Its answers tell the requester whether this machine has the repo, an agent type, and a commit or the newest of a list of commits, and whether an agent, agent directory, branch, tmux session or message queue here uses an id. They also tell which agent here holds a nickname and whether `tmux` and `claude` are on the PATH of this machine's `ib watch`. For a type that gives the sandbox here, a machine that cannot run it says why: its platform when it is not macOS, else that `sandbox-exec` was not found. No sandbox problem does not tell a disabled sandbox from a working one. That answers questions about ids, branches and commits that the `agents` reply does not list. It is within the trust pairing grants: a paired machine can already start agents here and attach a terminal to them (**Remote terminal** below), from which it could read all of this.

**Carrying commits.** `ib move <agent> <machine> --commits` runs the move check (**Moving agents** above), then carries the agent's commits to the machine that would receive it, as a git bundle over the trusted link (`src/peers/move-bundle.ts`, `src/peers/move-commits.ts`). It moves nothing else: the receiving machine keeps the commits in a hidden ref, `refs/itsybitsy/incoming/<id>`, outside its branches, until a move places them, and nothing is pushed to or pulled from a remote. A later carry of the same agent replaces the ref; one with nothing to carry leaves an earlier ref as it was. `--check` and `--commits` do not go together (`--check and --commits do not go together`).

- **What it needs.** The receiving half's reply names `shared`: the newest of the agent's merge base and its sampled history that the receiving repo has, or null without one. A reply with no `shared` at all comes from an ib before bundles, on the paired machine or in this machine's `ib watch`, which rebuilds the reply it relays (`<to> runs an ib without move bundles, or this machine's ib watch predates them: update ib there, or restart ib watch here`); source facts with no `history` say the same of the agent's machine (`<from> runs an ib without move bundles, …`). Either way the move's problems follow. Without a shared commit nothing is carried (`The commits of <id> cannot be carried from <from> to <to>: <to> named no commit to start a bundle from`), nor with one the agent's machine did not offer, its merge base or a sampled commit (`…: <to> named a commit the agent's history was not sampled at`). The move's other problems do not concern its commits: the carry goes ahead and lists them after its result, or after the reason it stopped (`The move itself would still be refused:`). Only a Claude agent's commits are carried (`Only Claude agents can move; <id> runs <cli>`), checked where the bundle is built, so in both directions; an agent whose record cannot be read, such as one still being spawned, says nothing about its CLI and is refused (`The metadata of <id> could not be read`).
- **The bundle.** It holds the agent's branch, `refs/heads/agent/<id>`, with every commit after `shared` (`git bundle create <file> refs/heads/agent/<id> ^<shared>`), built in a scratch folder under the repo's `.itsybitsy/move-bundles/`, which is removed afterwards; a folder there an hour old, left by an ib watch that died mid-carry, is removed before the next one is made. The repo must still be a repo of its own at its registered path (`Repo <name> is not at its registered path on this machine`), so a repo that is gone is not recreated nor taken for one that encloses its path. `shared` must be a commit in the branch's history, that very object: not a tag naming one, nor a longer id that a 40-digit one abbreviates in a SHA-256 repo (`Commit <short> is not in the history of agent/<id>`). A branch that adds no commit after `shared`, its head being `shared` or behind it (a branch reset behind the negotiated commit), is not bundled: the receiving machine already has every commit. A bundle over 256 MiB is refused (`The commits of <id> make a bundle over 256 MiB`): its size is measured every 100 ms while git writes it, and git is stopped once it is over. The head a carry reports is the one the bundle holds, read from it: the branch can move while git packs it, and a head that no longer has `shared` in its history is refused (`Branch agent/<id> changed while it was bundled; try again`).
- **Storing it.** The receiving machine refuses a bundle whose header (up to its first blank line) it does not see whole within 64 KiB (`The bundle of <id> has no header this ib reads`) or that says it leaves objects out (a v3 `@filter` line; `The bundle of <id> leaves objects out`), and checks that its repo can take it (`git bundle verify`, whose exit status does not say which check failed: `This repo cannot take the bundle: it lacks the commits the bundle starts from, or the bundle is malformed`), that the bundle holds exactly that branch (`git bundle list-heads`; `The bundle does not hold exactly the branch of <id>`) and, for a pull, that its head is the one announced. With the pairing re-read (and for a pull, this machine's CLI still there, with no cancel or timeout it recorded, and this watch still owning the endpoint), it stores the objects with `git bundle unbundle`, which unlike a fetch touches no ref, submodule or remote, and checks that the head is a commit whose objects are all there, down to the history the repo's refs already hold (`git rev-list --objects --quiet <head> --not --all`; a partial clone's own missing objects stay missing, as under its other commits); any of these failing is `The commits of <id> did not arrive whole`. `shared`, the commit the pull asked to start after or the one a push's header names, must be a commit already here (that very object, checked before anything is stored, so neither a tag nor a commit the bundle itself would bring passes) and in the head's history (`The commits of <id> do not follow from <short>`). Only then, with the same checks made again (the pairing first, then the CLI's), does `git update-ref`, run with no `core.hooksPath` hooks, point the hidden ref at the head. That update is the carry's commit point: it runs after the store's deadline, not under it, so that deadline never reports a failure while the ref may still change (the last pairing and CLI check before it has a deadline of its own; the requester's own wait, or a reply lost after FIN, still ends as an unknown outcome), and once begun it is not stopped (it takes milliseconds), since a kill mid-update would leave the ref's lock file and refuse the next carry. Every git command runs with lazy fetching, optional locks, fsmonitor and replacement objects (`GIT_NO_REPLACE_OBJECTS`, so a `git replace --graft` gives no ancestry here that the commits lack) off, without the variables that point git at another repository, object store or config (`GIT_DIR`, `GIT_OBJECT_DIRECTORY`, `GIT_CONFIG_PARAMETERS` and the rest of `git rev-parse --local-env-vars`), and in a process group of its own, so a stop takes its helpers (`pack-objects`, `index-pack`) with it. A scratch folder is removed without holding the bundle slot, and one that cannot be removed is left to the next sweep; it does not fail the carry.
- **Deadlines.** Building a bundle (from finding the repo to hashing the file), preparing to receive or pull one (finding the repo, making its scratch folder and opening the file there), and storing one each have 45 s (`<Bundling|Preparing for|Storing> the commits of <id> took longer than 45 s`), after which its git is stopped and the phase fails even while a wait that cannot be stopped, such as a stalled file read, still holds it; nothing it does after that changes a ref. That is within the requester's 60 s wait for progress. A push receiver writes a space while the body arrives, at most every 10 s and once per KiB received, with one such write outstanding at a time, and a newline once the body and FIN are in (both JSON whitespace before its reply; a refusal waits for a marker write under way, so it is never cut into): each starts the sender's wait again, so neither the last stream window of a slow link, which can take longer than 60 s to arrive, nor the store uses it up. A pull renews its CLI's wait when this machine is ready to ask, when a reply header with a body arrives, and when the body is in, so its three phases (preparing here, building there, storing here) each get their own; a reply with nothing to carry has its own 45 s to check its head here. The work before a transfer (packing a push, preparing a pull) also ends with the connection it is for, so a dropped link frees the slot at once. A slow phase therefore ends as its own failure and frees the bundle slot. The transport gives the responder no notice when a requester stops a request it has finished writing; the deadline is what ends that work. A phase stopped by `ib watch` shutting down fails as that, not as the git it stopped, and the CLI reads it as `ib watch stopped while carrying commits; the receiving machine may already have them`.
- **One at a time.** Each `ib watch` carries one bundle at a time, in any role: pushing or pulling for its CLI, receiving a push, or serving a fetch. A carry its CLI asks for while one runs is refused (`Another carry of commits is running in this ib watch; try again`), and a request from a peer is answered `busy, try again`. A carry whose CLI is gone without a cancel (its terminal closed) stops at the outbox's next tick (`Carry interrupted`), so it does not hold the slot for the rest of its transfer. A cancelled carry leaves its stream to settle without closing the connection, whose other streams go on; until it has, the next carry on that connection is refused (`A cancelled carry of commits with <machine> is still closing; try again`), so a peer that holds such streams open cannot pile them up.
- **Directions.** When this machine has the agent, its `ib watch` builds the bundle and pushes it with `move-bundle`, and the reply must name the hidden ref and the head it sent; one that does not, after FIN, is an unknown outcome (`outcome unknown — check <machine>`), so check the receiving machine before carrying again. When the paired machine has it, this machine's `ib watch` pulls it with `move-bundle-fetch` and stores it here. Either way the CLI hands the carry to this machine's `ib watch` through the peer outbox (`{peer, moveCommits: {direction: "push" | "pull", repo, id, shared}}`), with a wait renewed by the transfer's progress. Its output is `{head, ref}`, `ref` null when nothing needed carrying. The CLI prints `Carried the commits of <id> from <from> to <to> (<head's first 10 digits>); <to> keeps them as refs/itsybitsy/incoming/<id>`, or `<to> already has every commit of <id> (<head's first 10 digits>)`. A carry that fails is `Could not carry the commits of <id> from <from> to <to>: <reason>`. A carry that ends without a result names the machine that may have the commits anyway, the paired machine for a push and this machine for a pull: 60 s with no progress is `the commit transfer made no progress for 60 s; <machine> may already have the commits (check refs/itsybitsy/incoming/<id>)`, and Ctrl-C once the carry is handed over is `Carry cancelled: <to> may already have the commits of <id> (check refs/itsybitsy/incoming/<id> there)`, exit 130. On Ctrl-C the CLI reads its result once more, for up to 150 ms; a result that came back, carried or failed, is the outcome and is reported as such. This machine's own `ib watch` failures are not the paired machine's: one too old to carry is `This machine's ib watch predates carrying commits: restart ib watch here`, and one that stopped, whose endpoint stopped (even after a push's FIN), or that died with the carry claimed, is `ib watch stopped while carrying commits; the receiving machine may already have them`. Ctrl-C before `ib watch` took the request is `Carry cancelled before it started`.
- **`move-bundle`.** A framed request: the header `{op: "move-bundle", repo, id, shared, size, sha256}` (a stored registry name, a valid agent id of at most 255 characters, the commit the receiving half named, a size from 1 byte to 256 MiB and the body's SHA-256), the body, then FIN. The receiver requires the repo registered there once (`Repo is not uniquely registered on this machine`), reads the body into a scratch file, writing each chunk in full, checks its SHA-256 (`The bundle arrived damaged (SHA-256 mismatch)`) and FIN, and stores it as above. It replies `{op: "move-bundle", ok: true, head, ref}` and logs `peer link: <peer> carried the commits of <id> into <repo> (<head's first 10 digits>)`, or an error reply, logged as `peer link: move-bundle from <short id> failed: <reason>`. The dialer has no overall deadline, only the transfer's idle timeouts. The spaces the receiver writes while the body arrives (at most one per KiB of the declared size, and one more; more is a protocol error) and the newline once it is in renew the dialer's idle wait and count as the transfer's progress. A success counts only for a receipt newline that began arriving after this side had written the whole body and attempted FIN, and only for the head sent, kept under the hidden ref; any other reply after FIN is malformed, an unknown outcome. On the receiver, a marker write that does not settle within 60 s, or a receipt write that fails, gives the stream up: it is cancelled, no refusal is written behind it, the failure is logged (`peer link: move-bundle from <short id> failed: The reply stream stalled`) and the slot is freed. A client check that finds the CLI gone ends the exchange through its signal, as Ctrl-C does, so the stream is left to settle rather than closing the connection. A reply lost after FIN is `outcome unknown — check <machine>`, since the receiver may have stored the bundle. An ib without move bundles refuses the frame (`Malformed frame header`), read as `<machine> runs an ib without move bundles; update ib there`.
- **`move-bundle-fetch`.** A JSON request `{op: "move-bundle-fetch", repo, id, shared}` (a stored registry name, a valid agent id, a commit id). The receiver resolves the exact id in the one repo registered under that name (`Agent not found: <id>`), builds and hashes the bundle as above, opens it, and re-reads the pairing; a failure until then is an error reply, logged as `peer link: move-bundle-fetch from <short id> failed: <reason>`. It then answers with a framed reply: `{op: "move-bundle-fetch", head, size, sha256}` and the body, or `size` 0 with no `sha256` and no body when nothing needs carrying, then FIN. It logs `peer link: <peer> fetched the commits of <id> in <repo> (<head's first 10 digits>)`. The dialer streams the body into a scratch file, writing each chunk in full, checks its size, SHA-256 and FIN (`malformed` replies are protocol errors), and stores it as above. A reply with nothing to carry is believed only when its head is a commit already here, in `shared`'s history (`The commits of <id> are not all here (head <short>)`). An ib without move bundles answers `unknown op "move-bundle-fetch"`, read as `<machine> runs an ib without move bundles; update ib there`.
- **Disclosure.** A paired machine can make this machine store a bundle's objects in a registered repo and point one hidden ref per agent id at its head. It can also read one of this machine's Claude agents' commits after a commit it names: their contents, messages and authors, the agent's branch and the main commits between. That is more than a remote diff discloses (which sends no history), and within the trust pairing grants: a paired machine can already start agents here and attach a terminal to them (**Remote terminal** below).

**Remote acknowledgements.** A paired dashboard acknowledges one of this machine's questions with `acknowledge` (§20.5). The dashboard uses its remote-start caller decision and needs the connected link; each request uses the shared peer exchange with a 30-second deadline. The receiver requires a stored registry name and a question id without control or format characters. It matches the repo among its current registrations, ignoring case, and refuses a name that is not registered exactly once. It re-reads the pairing for the authenticated peer id immediately before it runs the local `acknowledgeQuestion` (§4.4) in that repo, and a failure returns its error. As for `ib acknowledge`, an id that is already acknowledged is accepted again. A success logs `<peer> acknowledged <id> in <repo>` to `watch.log`, shows the same notice and refreshes the receiving watcher. The CLI `ib questions` and `ib acknowledge` stay local.

**Remote permissions.** A paired dashboard reads and changes the permissions of one of this machine's agents with `permissions` (`b`, §20.5). With neither field the request reads the agent's effective spawn capability: its per-agent `canSpawnChildren` override, else its type's, else `!worker`, the order the intercept-task hook uses. `allow` adds one entry to the agent's `settings.local.json` allow list, and `canSpawnChildren` sets the per-agent override. The dashboard uses its remote-start caller decision (`Remote permission changes are disabled …`) and needs the connected link. Each request uses the shared peer exchange with a 30-second deadline; for a change, a timeout or a reply lost after FIN reports `outcome unknown — check <machine>`. The receiver requires a stored registry name, a valid agent id, an `allow` entry that passes the dialog's character check with no surrounding space, a boolean `canSpawnChildren`, and not both fields. It matches the repo among its current registrations, ignoring case, refuses a name that is not registered exactly once, resolves the agent by its exact id among that repo's active agents, and refuses a coordinator (`Remote coordinators are read-only`). It re-reads the pairing for the authenticated peer id, then does what the local `b` does (`src/agent-permissions.ts`): an entry already listed is refused as `Already in allow list`; a spawn change writes `meta.json` and re-seals a sandboxed agent, restoring `meta.json` when the re-seal fails; then the agent is told, as `ib send` from the user would. A refusal or failure replies with the notice the local dialog would show. When only the message to the agent fails, the change stands and the reply carries the reason as `notifyError`. A success logs `<peer> added <entry> to <id> allow list in <repo>` or `<peer> enabled|disabled sub-agent spawning for <id> in <repo>` to `watch.log`, with ` · notify failed: <reason>` when the message failed, and shows the same line as a notice, red when the message failed. There is no CLI form. The pairing is the only gate on the receiving side, with no per-request approval: a paired machine can already start agents with any prompt and attach a terminal to them (**Remote terminal** below), so widening an agent's allow list or letting it spawn is within that trust.

**Remote Esc.** A paired dashboard sends Escape to an agent or the system coordinator with [Send Esc] in the selected row's `s` dialog (§20.5). The dashboard uses its remote-start caller decision, worded as for a remote send (`Remote sends are disabled …`), and needs the pairing (`Machine is no longer paired`) and the connected link (`<machine> is disconnected`). Each request uses the shared peer exchange with a 15-second deadline (`Esc request timed out`). The request is JSON under the 4096-byte cap of every op but `new-agent`, and the dialer refuses a longer one before writing it; the reply is `{"ok":true}`, and an error reply's reason is cleaned to one line of at most 80 characters. A timeout or a lost reply is a failure, not an unknown outcome. The receiver reads only `repo` and `id`. A request with `id: "@system"` and no `repo` targets the launch pane in this machine’s system coordinator session. The receiver looks up the recorded pane and checks its identity, live state and foreground command in tmux when sending Escape. A missing session or an unverified pane returns an error. If tmux is handling keys itself (for example, in copy mode), the receiver asks the user to exit that mode and retry. For an agent, the receiver requires a stored registry name without control or format characters and a valid agent id, so a path is refused. It matches the repo among its current registrations, ignoring case, refuses a name that is not registered exactly once, and resolves the agent by its exact id among that repo's active agents, read from their metadata as for `permissions`. Repo coordinators use the same registered-agent lookup. An agent whose metadata has no `tmux_session` is refused with `No active tmux session`. The receiver re-reads the pairing for the authenticated peer id immediately before it sends Escape to the resolved target (`tmux send-keys … Escape`), and a send-keys that fails is refused with `tmux send-keys failed`. A success logs `<peer> sent Esc to <id> in <repo>` or `<peer> sent Esc to @system` to `watch.log` and shows the same notice; a failure logs `peer link: agent-esc from <short id> failed: <reason>`. There is no CLI form. **Disclosure:** a paired machine learns whether an agent with that id exists in that repo and whether it has a live session (a recorded session that send-keys reaches), and it can interrupt the agent's current turn. A paired machine can also learn whether the system coordinator’s launch pane is reachable and interrupt its current turn.

**Remote snapshots (plan Phase 10).** A paired dashboard takes `S` on one of this machine's agents with `agent-snapshot` (§20.5), and this machine runs its own snapshot code for it (`src/agent-snapshot.ts`, which the local `S` runs too): a fresh capture, state detection, the unwrapped and wrapped bodies and the four files under the agent's `debug-logs` and this machine's `~/.itsybitsy/snapshots`, named and written as the local `S` writes them; then the note, with `agent-snapshot-note`. The host side is `src/peers/remote-snapshot.ts`. The dashboard uses its remote-start caller decision (`Remote snapshots are disabled …`) and needs the pairing (`Machine is no longer paired`) and the connected link (`<machine> is disconnected`). Each request uses the shared peer exchange with a 15-second deadline (`Agent snapshot request timed out`, `Snapshot note request timed out`). A timeout or a lost reply is a failure, not an unknown outcome, though the host may have written its files. Both requests are JSON under the 4096-byte cap of every op but `new-agent`.
- **Inputs.** `repo` and `id` must be strings (`Expected repo and agent id`). `width` is the viewer's center-pane width, an integer from 17 to 1000 (`Snapshot width must be an integer from 17 to 1000`); the dialer clamps its own into that range. 17 is the narrowest center pane a dashboard draws: its 140-column minimum terminal with the widest, 120-column sidebar. 1000 is the pinned tmux width. Every field is checked before anything is read. The host serves only an agent the `agents` reply lists, matched as the right-pane reads match it, by exact id and by registered repo name ignoring case (`Agent not found`, the system coordinator included), and refuses a repo coordinator (`Remote coordinators are read-only`), which the local `S` never reaches. An agent whose metadata has no `tmux_session` is refused with the local notice's text, `No tmux output captured`.
- **Capture.** The host runs the local capture's tmux command (`tmuxCaptureCommand`: `tmux capture-pane -t =<session>: -p -J -S -5000 -E -`), ANSI stripped as `captureTmuxOutput` strips it, through the right-pane reads' bounded runner, never a synchronous spawn: in its own process group, a stop killing the whole group with SIGKILL, reaping tmux and waiting up to 2 s more for the rest of the group to be gone (**Agent right-pane reads** above). One 10 s deadline covers the whole snapshot, under the requester's 15 s: the capture, the processing, the reply and the writes, until the files are published. At it the host stops what is running (the capture that way, the processing at its next yield, a pairing check at once, the writes before their next step), removes any staging files and refuses with `Agent snapshot took longer than 10 s`, having written nothing. The host keeps at most 8,388,608 bytes of the capture's output, and the same of its error output; one byte more stops the capture that way and refuses it with `Agent capture is over 8388608 bytes`, so a cut capture is never saved. A capture that tmux fails, that cannot be started, or that is empty is refused with `No tmux output captured`, as locally, and writes nothing.
- **Disconnect.** The connection's signal stops the snapshot the same way at any point before its files are published. Nothing is written, the pairing re-check after it fails on the closed connection, and no reply is sent.
- **Processing.** Then the local code runs: state detection on the raw capture, both bodies (the wrapped one at `width`) and the name `snapshot-<timestamp>-<state>`. It shares the host's event loop (`src/cooperative.ts`): the tab expansion (64 Ki UTF-16 units at a time, which gives the same text however the capture is cut, since a tab becomes three spaces wherever it is), the word wrap, the join of its rows and the reply's cleaning and fitting run in steps that give the loop back after each 10 ms slice of work, the deadline and the disconnect checked after each yield, and the wrap measures a long line only as far as the pane's width. Measured end to end on 8 MiB captures (prose, one 8 MiB line, one CJK line, a 5,000-row table), the longest the loop is held is about 45 ms. The pacing has a limit: it yields between lines, between table rows and between slices of a long line, but some units are processed whole. One grapheme, however many combining marks it carries, is measured whole. A table's structure scan reads each row in one pass. State detection runs over the capture in one call. So a capture made of such a unit holds the loop for as long as that unit takes (measured in review: about 100–175 ms for a grapheme of four million combining marks, about 245 ms for a 7 MB borderless table). That content comes from the agent's own pane on this machine, never from the requester, and the host's own live pane pays the same cost to wrap it. The local `S` runs the same steps with nothing to stop them and writes what it always wrote.
- **Folders.** Every folder a snapshot writes in is walked one component at a time from a trusted root before anything is written in it. Each component below the root is made with one `mkdir` when it is missing, never recursively through a component not yet checked, and checked with `lstat` once it is there. A component that is a symlink, or anything but a directory, refuses the snapshot or the note before anything is made inside it, with `Snapshot directory is not a plain directory`, which names no path. For the agent's `debug-logs` the walk starts at the agent's own directory: that directory and `debug-logs` are checked, and `.itsybitsy/agents` (or `archive`) above them is trusted. For `~/.itsybitsy/snapshots` the walk starts below `~/.itsybitsy`, which is trusted as the user's own directory: it holds the pairing itself (`peers.json`, the secret key), and a dotfiles manager may make it a symlink; `snapshots` is checked. A missing root is made as `mkdir -p` makes it. Both folders are walked before either is written in, for the four files and for the note's two. The host keeps each checked component's device and inode. It stages a file only in a folder it walked, checks that folder again (still a plain directory, still the same one) right before each staging file is created, and checks every folder again right after the last pairing and stop check, right before the renames. A component swapped since, for a symlink or for another directory, refuses the snapshot before any rename, and its staging files are removed at their paths; a folder moved away takes its staging files with it. The note and the viewer's copy (§20.5) use the same walk and checks. The local `S` and its note use the walk, then write their files as they always have (no staging, so no checks after the walk). A local `S` refused this way shows `Snapshot error: Error: Snapshot directory is not a plain directory`, and its note `Note save error: Error: Snapshot directory is not a plain directory`, as a local write failure shows. What remains: Node and Bun have no directory-relative `mkdir`, `open` or `rename` (`mkdirat`, `openat`, `renameat`), so each of those calls resolves its folder's path again. A process that can replace a component, and swaps it for a link in the moment between a check and the next call, can still get that one call resolved through the link: a missing folder below it or a staging file created in the link's target, or, if it swaps the component back for the check before the renames and for the link again after it, a rename there. Each window is one file-system call wide, and what it can place is a snapshot, copy or note file under its fixed name.
- **Writes.** Right before its first write, the host checks the pairing again; once it no longer holds, nothing is written (`Machine is no longer paired`, and the re-check after the answer closes the connection with code 1). Each of the op's pairing checks, this one and the last one before the renames, is raced against its stop: the lookup reads `peers.json`, which the responder allows 60 s, far past the 10 s deadline, so a deadline or a disconnect during it ends the op at once, its staging files removed, and the lookup's later answer is dropped. Each of the four files is written first to a staging name in its own folder, `.<file name>.<12 hex digits>.staging`, created exclusively (`O_CREAT | O_EXCL | O_NOFOLLOW`), so the host never opens a file that exists; a staging name is never a snapshot's name. Once all four are staged and the reply is built, the host checks the pairing and the stop a last time and renames each file into place. A rename replaces whatever entry is at the file's path without opening it: a FIFO there is replaced, never opened (an open would wait for a reader), and a symlink is replaced, its target untouched. A directory at a file's path refuses the snapshot before any rename (`Could not write <file name>: EISDIR`). A stop or a failure before the renames removes the staging files, so nothing is written; once that last check passed, the renames are the commit point and nothing stops them. The writes start no process. A failed write is refused as `Could not write <file name>: <error code>` (`Could not create <folder name>: …` for a folder), never with this machine's path.
- **Reply.** `name` is the snapshot's name, and `state` and `reason` are what state detection found, each one line with its control and format characters dropped. `text` is the unwrapped body: the `State:` and `Reason:` lines those two fields make, a blank line, then the capture, its line breaks kept, a tab as three spaces and every other control and format character dropped. A reply over 1,048,576 bytes keeps the whole header and the capture's newest whole lines that fit, as a pane read does, or, when no line with text fits whole, the end of the newest one, cut on a code point; the host's files keep the whole capture. The host builds the reply before it publishes the files, under the same deadline and in the same steps (**Processing** above). The dialer cleans the four fields again. It requires `name` of at most 128 characters, `state` of at most 64 and `reason` of at most 256, and a `text` that begins with the header its own `state` and `reason` make; anything else fails as `malformed agent-snapshot reply`. It checks no more than that: the viewer's copy is named only from its own validated values (§20.5), and only the host acts on `name`, which it checks against its own grammar.
- **Note.** `agent-snapshot-note` carries `repo`, `id`, `name` and `note`, resolved and refused as above. `name` must be exactly a name the host's own code gives: `snapshot-`, a timestamp `YYYY-MM-DDTHH-MM-SS-mmmZ`, `-` and one of the agent states, so no `/`, no `..` and nothing else (`Invalid snapshot name`). That snapshot's unwrapped body must be a regular file in that agent's own `debug-logs` (`Snapshot not found`), so another agent's snapshot is not found. `note` is cleaned as the reply's `text` is, then trimmed; one that is left empty is `Expected a note`. With the pairing checked again right before it writes, the host writes `<note>` and a line break to `<name>-note.txt` next to both copies, as the local note does, with the folders and writes above: both folders walked, both files staged, the pairing and the stop checked a last time and the folders again, then both renamed. A 10 s deadline covers the note from its request to the renames (`Snapshot note took longer than 10 s`): its work is two small files, but it waits on the same 15 s requester timeout as the snapshot, so it keeps the same 5 s for its refusal to cross. The request is capped at 4096 bytes, so the dialer refuses a longer note (`Note too long: its request is over 4096 bytes`) before it opens a stream or writes anything.
- **Admission.** Both ops hold one of the right-pane reads' slots (`RightPaneReadSlots`, **Agent right-pane reads** above), counted with those reads and the probe. Past either cap they are refused at once with `busy, try again`, which the dialer reads as a busy reply, and nothing is spawned or written.
- **Logs.** A success logs `<peer> saved snapshot <name> of <id> in <repo>` or `<peer> saved a note on snapshot <name> of <id> in <repo>` to `watch.log` and shows the same notice. A failure logs `peer link: agent-snapshot from <short id> failed: <reason>` (`agent-snapshot-note` for a note's). There is no CLI form.
- **Disclosure:** a fresh capture of the agent's pane, up to its last 5,000 lines and at most 1,048,576 bytes of reply, and the state this machine's detection finds in it, with the reason, cross to the paired machine. The paired machine can also make this machine write snapshot and note files in the agent's `debug-logs` and this machine's snapshots folder, and through no link in either folder's path (**Folders** above): per `S`, four files whose capture is at most 8,388,608 bytes, and per note two files of what fits in a 4096-byte request. That is within the trust pairing already grants: a paired machine already reads the agent's pane (**Agent pane** above) and can attach a terminal to it (**Remote terminal** below).

**Remote terminal.** A paired peer can attach an interactive terminal to one of the responder's agent tmux sessions (`src/peers/terminal-frame.ts`, `terminal-host.ts`, `terminal-relay.ts`, `attach-command.ts`).

- **Frames.** A frame is one type byte, a u32 big-endian payload length and the payload: open (1) `{"agent","repo"?,"cols","rows"}`, data (2) raw bytes of at most 64 KiB, resize (3) u16 big-endian cols then rows, exit (4) `{"code":<int or null>,"reason"}`. Open and exit payloads are at most 4096 bytes. Sizes are integers from 1 to 1000. A stream whose first byte is 1 is a terminal session: a framed `send` or `new-agent` starts with 0 and a JSON request with `{`. The terminal stream holds no header-reader slot while it lasts.
- **Host.** The responder reads the open frame (60 s idle deadline) and checks the pairing again. It then looks up the agent by id among the agents the `agents` reply lists (the watcher's last fully detected agents with readable records, never the system coordinator), within the named registry repo (ignoring case) when the open names one. An agent shown with a broken record is refused as `no agent <id> on this machine` and does not count toward a shared id. A missing agent, an id two repos share without a repo, a session name outside `[A-Za-z0-9_-]`, more than 8 live sessions in this `ib watch`, or a responder without terminal support each return an exit frame alone (`code` null) and FIN. A malformed or unknown frame, an open that names a peer, or a stream that ends inside a frame closes the connection with code 3. Otherwise it sets `window-size latest` on the session, as the Ghostty attach does (§10), and runs `tmux attach-session -t =<session>:` under a PTY of the client's size. TMUX and TMUX_PANE are removed from its environment and TERM is `xterm-256color`. Data frames go to the PTY and resize frames resize it. Its output returns as data frames through one ordered writer. Nothing throttles that output: Bun.Terminal cannot pause its PTY reads, and the tmux server, not the attach-session process, writes the PTY. So when output outruns the link it queues, and past 4 MiB queued the session ends with `terminal output outran the link`. Attaching again redraws the current screen. FIN from the client sends SIGHUP to the tmux client, which detaches. The agent keeps running. When the process exits, the host pins the window back to `PINNED_TMUX_WIDTH` unless another tmux client is still attached (a local Ghostty attach, another remote one), then sends `{"code": <exit code>, "reason": <why>}` and FIN. `why` is `exited`, `the client detached`, or the failure that ended it. The host re-reads `peers.json` every 5 s. Once the peer is gone it kills the tmux client and closes the connection with code 1. `watch.log` gets the attach, each refusal and the end.
- **Relay.** While its endpoint is bound, the endpoint-owning `ib watch` listens on `~/.itsybitsy/peer/terminal.sock`, mode 0600 in the 0700 peer directory. It removes a stale file first, since it holds the endpoint lock, and removes the socket when the endpoint closes. The client's open frame also carries `peer`, a full id or a name compared in clean form (§17.1 **Clean names**: `laptop-b` and `Laptop B` both name a peer paired as `Laptop B`), and must arrive within 10 s of connecting. The relay resolves the peer against `peers.json`, takes the poller's live connection, and opens a stream. It forwards the open frame without `peer`, then whole frames both ways. An unknown or ambiguous peer, a disconnected one, or a failed stream open reaches the client as an exit frame. If the stream fails or ends without an exit frame, the client gets one with the reason (`connection lost: …`). When the client disconnects the relay finishes the stream's send half (or resets it after a write error), and either detaches the remote client.
- **Client.** `ib peer attach` (§12.1.3) needs a TTY on stdin and stdout. It sends the open frame with the terminal's size, puts stdin in raw mode, sends every input chunk as data and every `resize` of stdout as a resize frame. It writes data frames to stdout unchanged: the remote output may contain any terminal escape, as with any terminal. When the socket closes it restores the terminal. On a 0 exit code it exits 0. Otherwise it prints `[remote terminal ended: <reason>]` with control and format characters removed, waits for Enter, and exits 1.
- **Trust.** The pairing is the only gate. A paired install gets a writable tmux client, and tmux commands reach every session on the responder's tmux server and can open a shell outside any agent sandbox. That is within the trust pairing already grants: a peer can start agents with any prompt. There is no per-attach approval. The dialing `ib watch` applies its startup human-caller decision (§20.4 **Remote starts**), as its dashboard does for its own sends, starts, reads and lifecycle commands: while it denies, `C` shows the reason and the relay answers every open with it as an exit frame (`Remote terminals are disabled while ib watch runs inside tmux; …`). That decision is the relay's only caller check. The `ib peer attach` CLI refuses attributed agent callers and accepts the tmux session opened by `C`. On the dialing side, a process with direct access to the socket can type into the peer's sessions. The kernel sandbox denies sandboxed agents that connect with a `network-outbound` unix-socket deny on the peer directory, which blanket unix-socket allows cannot reopen. The hooks deny `ib peer attach` to every agent (§12.1.3). Two routes stay open. First, the local tmux server: an agent that can reach it can type into an open `ib-remote-*` session, or start `ib peer attach` outside any sandbox, and so reach the peer's tmux and shell. That is a sandboxed spawner, which keeps the tmux socket (SPEC-SANDBOX §4C.3, an accepted escape), or any unsandboxed agent allowed to run `tmux`, which the hooks do not gate. Second, the socket itself: for an unsandboxed agent, the embedded `_all.md` denies `~/.itsybitsy/peer/terminal.sock` like `secret.key` (an installed copy gets the line by hand), with the limits §12.1.3 records: the hook refuses file tools and the Bash spellings it resolves, not a relative spelling or a program that builds the path itself.

| Close code | Meaning |
|---|---|
| 0 | normal shutdown or removal of the peer from `peers.json` |
| 1 | `not a peer` |
| 3 | a malformed request, a transport teardown still pending after its grace period, or a pairing lookup that failed (`pairing lookup failed`) |

**Slow links.** A large attachment on a slow path (seen: 6 MB at about 33 KB/s) can hold back every other stream on both of a pair's connections for longer than a request's 30 s deadline, since each side dials the other. These rules keep the link up and put the slowness in `watch.log`:

- **Transfers per peer** (`src/peers/transfer-activity.ts`). An outbound send or new-agent with files is a transfer from the call that makes the request, before its stream opens, until its reply; one that fails before writing anything (no stream, missing staged files) still logs both lines, with 0 bytes. An inbound one is a transfer from the moment its receipt owns the body until its commit, when every body has arrived and verified; a replay that consumes no body is not one. A `watch-log` copy (**Watch log copies** above) is a transfer on both sides, so a slow copy keeps the link as an attachment does. The requesting side's runs from the arrival of a valid reply header (its file count and declared total are the line's) until the last body and FIN, or the copy's failure, with a progress report per body chunk received. The responding side's runs around its reply's write, with a progress report per chunk QUIC accepted; it ends ok once QUIC has accepted the last write and FIN, failed when the write fails. No reply follows, so the responder knows only that its writes were accepted, not that the requester has the bytes: its end line counts bytes written and times the write to FIN. Up to a stream window of the reply can still be in flight then, so after an ok end the requester keeps counting as moving bytes for 60 s (`TRANSFER_PROGRESS_WINDOW_MS`) measured from the end (`endsAtLastWrite` in `transfer-activity.ts`). A carry of commits (**Carrying commits** above) is a transfer on both sides as well: the pusher's (`move-bundle to`) from the request until the receiver's reply, the push receiver's (`move-bundle from`) from its header until the bundle is stored, the puller's (`move-bundle-fetch from`) from a reply header with a body until its end, and the fetch responder's (`move-bundle-fetch to`) around its reply's write, which ends as the `watch-log` responder's does. No other transfer ends that way: an outbound send's or new-agent's ends at the peer's reply, and an inbound one's at its commit. What follows the commit (the enqueue, a remote start's spawn) neither counts toward the receiver's line nor fails it, so the receiver's line is the link's own rate. The sender's line ends at the reply and so includes that work: for a new-agent it includes the remote start (a worktree and a tmux session), so read the receiver's line for throughput. Each progress report (a body chunk QUIC accepted for sending or one received, a header write, a reply fragment, including a remote start's files-received signal) records the time for that peer id. A chunk QUIC accepted is not yet delivered: up to a stream window of it (about 1.25 MB) can still be in flight after the last write and FIN, which on a slow link is tens of seconds with no report. So a remote start's dialer arms its 30 s spawn deadline when the receiver says the files arrived, not at FIN; until then only the 60 s idle deadline applies, as for a send (**Remote starts with attachments**). Each transfer logs one line when it starts and one when it ends, nothing per chunk: `peer link: transfer started: <send|new-agent|watch-log> <to|from> <name> (<short id>): N file(s), B bytes`, then `peer link: transfer ok: …: M of B bytes in S s, R KB/s` or `peer link: transfer failed (<reason>): …` with the same figures. The `watch-log` responder's end line reads `M of B bytes written in S s, R KB/s`, ok or failed.
- **Request timeouts during a transfer.** While a transfer with the peer, in either direction and on either connection of the pair, has reported progress within its window (60 s by default, 70 s for an outgoing agent type publish to allow for coalesced progress reports), an `agents` poll or pane read whose 30 s deadline passes and whose stream teardown misses its 750 ms grace leaves the connection open instead of closing it with code 3. The kept request then keeps waiting for its stalled read, which settles when the late reply or a close arrives, and holds its slot meanwhile: the poller opens no second `agents` request for that peer, and a second pane read is refused as `Previous pane read is still pending`, so no unanswered streams pile up on the slow link. A late reply is the request's answer: a late `agents` reply updates the link as a poll would, and a late pane reply is the read's result. Meanwhile the link's state stays as it was (connected, the last lists, no new error). The kept request asks the rule again every 30 s; the first time it no longer holds, the connection is closed with code 3 as an unkept timeout would be. Each kept timeout is one line: `peer link: <name> (<short id>): agents poll timed out while a transfer with this peer had recent progress; keeping the connection` (`<coordinator-pane|agent-pane> read timed out …` for a pane read). Once no active transfer has recent progress and the 60 s tail of any successful `watch-log` reply has elapsed, a new timeout can close the link. A kept request checks again every 30 s. Other requests keep the plain teardown rule.
- **Stream priority.** A request stream that carries attachment bodies sets its send priority to -1 before its first write (quinn's `SendStream::set_priority`, `ATTACHMENT_BODY_PRIORITY`), and so do the reply stream of a `watch-log` copy (**Watch log copies** above), a `move-bundle` push and a `move-bundle-fetch` reply with a body (**Carrying commits** above). Every other stream keeps the default 0, so on that connection a poll, pane read, reply or other request goes out ahead of body bytes already queued. Priority orders streams within one connection only: it does not help the pair's other connection, or a path that is itself full.
- **Path.** Each trusted connection logs its network path when it opens, a dialed one at once and an accepted one only once its id has passed the allowlist (a non-peer gets only its `not a peer` line): `peer link: <dialed|accepted> <name> (<short id>): direct to <ip:port>, rtt N ms` or `… relayed via <relay URL>, rtt N ms`. That is the selected path. An accepting side can keep open paths with none selected; the line then says direct if any direct path is open, else relayed, and ends ` (none selected, N open)`. The addon's path events (`watchPathEvents`, stopped when the connection closes) recheck it, and a change of that answer, such as a relay to direct upgrade, logs `…: path changed: <path>`. Nothing polls.

**Connection log lines.** What each end writes to `watch.log` about its trusted connections, so both machines' logs can be read side by side (agents grep them for these formats). Each line states what this process observed when it wrote it, never an inferred cause; a reason that comes from the transport is passed through as `describePeerClose` gives it.

- `peer link: <name> (<short id>): disconnected (dialed|accepted, up <dur>): <reason>`, one format on both ends (`disconnectLine` in `peer-link.ts`). `<dur>` is `45s`, `7m05s` or `2h03m`. A peer with no name shows its short id in both places.
  - The dialer (the poller) writes it when a link it had marked connected fails. `up` counts from `connectedAt`. The reason is the failure: `no reply to the agents poll within 30 s`, or the close (`closed by the other side`, `the other side reported: <reason>`, `not a peer`, or the transport's own text, such as `timed out` or `closed`). A failure while not connected (a dial that fails, the same error again) keeps the once-per-change line `peer link: <name> (<short id>): <reason>`.
  - The acceptor writes it when a connection that passed the allowlist closes, after its `peer link: <short id> connected`. `up` counts from that check, and the reason is the close's. A close by this side, such as its own shutdown, writes it too.
- The acceptor's pairing checks (**Allowlist** above). Not a peer: `peer link: closed a connection from <short id>: not a peer` at the accept, `peer link: refused a request from <short id>: no longer a peer; closing` for a request. A lookup that failed: the same lines with `pairing lookup failed: <error>` in place of the reason (`peer link: refused a request from <short id>: pairing lookup failed: <error>; closing`), and close code 3, so the dialer does not report `not a peer` either. A lookup cut short because the connection closed writes no refusal and closes nothing. At the accept it writes `peer link: connection from <short id> closed during its pairing check: <reason>`, with the close's reason as `describePeerClose` gives it (`closed by the other side`, or `closed` for a close by this side); for a request, the disconnect line covers it. A handler's own re-check that fails logs `peer link: pairing lookup failed: <error>`, except one cut short by the close, and then refuses as it does for a removed peer, with code 1 or an error reply (**Allowlist** above). The `watch-log` handler's re-check is the connection's own check, so it writes the refusal lines above and closes with code 1 or 3.
- `peer link: answered <op> for <name> (<short id>) in 12.3 s`: answering a plain request/reply op (`agents`, `coordinator-pane`, `agent-pane`, `agent-prompt`, `agent-diff`, `agent-diff-text`, `agent-status`, `agent-log`, `agent-denials`, `agent-probe`, `lifecycle`, `reassign-candidates`, `acknowledge`, `permissions`, `agent-esc`, `agent-snapshot`, `agent-snapshot-note`, `move-check`) took 5 s or more from accepting its stream to writing its reply. Error replies count. When writing the reply failed, as it does after a dialer that cancels its stream gave up on it at its deadline, the line ends `; writing the reply failed`. A `move-check` dialer leaves its stream to settle instead, so a late reply can still be written. Sends, starts (`new-agent`, with or without files) and terminals are not timed.
- `peering: 1 s timer ran 9.8 s late`: while the endpoint is bound, the service runs a 1 s timer (`PeerService.startLateTimer`), and a tick that runs 5 s or more after it was due logs the delay, to one decimal. It is the measurement only: a blocked event loop, a suspended process and a system sleep all look the same from inside `ib watch`. The timer starts when the endpoint binds and stops when it closes or at shutdown.

**Poller.** Runs while the endpoint is bound; it polls once when the endpoint binds, then every 5 s.

- Each tick re-reads `peers.json`, so a newly paired peer is polled from the next tick, and a removed one is dropped: its connection is closed (code 0, `removed`) and its state forgotten. A removal from the Peers tab (§20.1) is followed at once, without waiting for the tick; a tick whose read started before that removal discards what it read, which may still list the peer, and polls the remaining peers. A `peers.json` that cannot be read keeps the known peers polled and is logged once per distinct error.
- Each peer keeps one live connection between polls and is redialed only once that connection has closed.
- The poller has at most one dial or poll request in flight per peer. A dial can take up to 30 s to fail, so ticks that come while one is pending skip that peer; other peers are polled as usual. A failed dial or request is retried on the next tick.
- Each `agents` request has 30 s to receive an answer. On timeout, the poller records `no reply to the agents poll within 30 s` and tears down the request stream. A settled teardown keeps the connection for the next poll. Teardown still pending after 750 ms closes the connection with code 3, and the next poll redials. Until the timeout, a connected peer still shows as connected. While a transfer with the peer is running and has reported progress within its window (60 s by default, 70 s for an outgoing agent type publish), or this machine's `watch-log` or `move-bundle-fetch` reply to the peer ended ok within the last 60 s, a timeout keeps the connection and the link's state instead, and the request stays in flight until its late reply or a close (**Slow links** above).
- **Manual reconnect** (Enter on a peer in the Peers tab, §20.1). The poller closes the connection it dialed to the peer, if it has one, with code 0 (`reconnecting`) and polls the peer at once. Whatever runs on that connection ends with it, as on a dropped link, including a request kept open through a transfer (**Slow links** above), this machine's other requests to the peer (its right-pane reads, probes, snapshots, diffs and lifecycle commands) and any transfer on that connection (this machine's sends, starts and `ib export-logs` copies): a reconnect does not wait for them. A connection the peer dialed to this machine belongs to the accept loop and is not touched, so a transfer on it (the peer's sends and starts to this machine, or this machine's `watch-log` reply to the peer) goes on. The close is on purpose: the link is marked disconnected and its last error cleared before it closes, so no disconnect line or error is recorded for it, and the request it ends records nothing either. The one-dial rule holds: a request in flight ends with the close, and its poll dials again as soon as it settles; a dial in flight is itself the reconnect, so nothing more starts. Each reconnect writes one `watch.log` line, `peer link: reconnecting to <name> (<short id>) on request: <what>`, where `<what>` is `closing the connection and dialing again`, `a dial is already in progress`, or `dialing now` (a peer with no connection). The poll's own lines follow: `connected to`, or its failure, which is logged even when it repeats the error from before the reconnect. Stopping the poller ends a pending reconnect.
- The link status is green `connected` after a successful poll on a live connection. A `busy, try again` reply on a live connection counts the same way: a link not yet connected becomes connected there, with its `connected to` line and `connectedAt`, so its later failure writes the disconnect line. Before the first outcome it is yellow `connecting`, and so it is from a manual reconnect until that reconnect's outcome (`reconnecting` in the link state). A failed dial or request, or a dropped connection, makes it red `offline`. It stays offline during retries until a poll succeeds.
- The poller keeps the following state in memory: connected or not, `connectedAt` (when it last became connected; null while not), `lastOkAt`, `lastError` (one short line: the dial's error such as `timed out`, `no reply to the agents poll within 30 s`, `not a peer`, `closed by the other side`, `the other side reported: <reason>`, or a malformed reply), and the repo, agent and question lists from the most recent successful reply. The lists survive a disconnect (§20.5). The service exposes it as `view().links`, in `peers.json` order, and notifies its listeners when something visible changes (connected, the error, the list, a name, or the set of peers); a poll that changes nothing but `lastOkAt` does not notify.
- The endpoint-owning `ib watch` publishes each visible change to `~/.itsybitsy/peer/remote-agents.json` by renaming a temporary file in the same directory. The snapshot records the lock generation and a `peers` array with one entry per peer, `{name, id, connected, lastOkAt, agents}`. The cached agent fields are `repo`, `id`, `nickname`, `state`, `repoName`, `repoPath`, `manager`, `createdEpoch`, `agentType`, `icon`, `model` and `summary`. Here `repo` is the registered name, `repoName` is the display name, `repoPath` is the path on the peer, and `summary` is the one-line excerpt from the peer's reply. Shutdown publishes the disconnected state. CLI readers count connected entries while the endpoint lock owner is alive. They require the snapshot generation to match the lock and check its PID and process start time. If the start time is unavailable, readers require a lock heartbeat within three poll intervals. A missing or unreadable snapshot or lock yields an empty list.
- `watch.log` gets a line when a peer connects, the disconnect line when a connected link fails (**Connection log lines** above), and otherwise a line when its error changes, not on every failed tick, one per manual reconnect (above), and one per timeout kept during a transfer or within 60 s after this machine's `watch-log` or `move-bundle-fetch` reply to the peer ended ok (**Slow links** above).
- Stopping (on exit, or with the endpoint after an accept-loop failure) cancels the timer and closes every connection with code 0; a dial still in flight is closed when it lands. The state is kept, disconnected.

### 20.5 Unified Repos in the Agents Tree

The Agents tab matches registered repo names across machines, ignoring case. Paths and display names play no part in matching. Each local repo keeps its display name, position, parent-directory grouping, path-based pin and local actions. A single registered local repo also gets a header when peer repos appear. Repos registered only on peers follow the local tree, sorted by display name. When the local repos are grouped by parent directory, those repos sit under a `Peer Only` parent-header, drawn and indented like the parent-directory headers and dropped with them once no repo header beneath it is shown. The first peer in `peers.json` order supplies a remote-only header's display name. A registration can appear even if its machine has no agents.

**Rows and navigation.** Each repo lists its local and remote agents together in spawn order, oldest first. Each tree is placed by its root's spawn time (`meta.created_epoch` locally, `createdEpoch` from a peer), whatever machine it is on, and the tree follows its root whole. When the V filter or the Favorites view hides a root, the rows moved up in its place keep that tree's place. A local root goes before a remote root spawned in the same second, and roots of two peers spawned in the same second keep `peers.json` order. Within each machine and repo, agents nest beneath their manager, siblings in spawn order as well. Local and remote agents follow one nesting rule, so every agent the machine lists, other than its hidden repo coordinators, is drawn exactly once. Missing managers and hidden repo coordinators leave their children at the root; a repo coordinator is hidden wherever it sits, before any cycle is looked for, so a cycle through a coordinator is drawn from the coordinator's children (for `a` managed by `b` and `b` by a coordinator that `a` manages, `b` is a root with `a` beneath it). Both machines nest from `meta.manager` in the order the machine lists its agents, so the same agents draw the same tree on either. A self-managed agent is a root. The agents that no root reaches are a manager cycle and the agents beneath it: the first of them in the order its machine lists its agents becomes a root, which enters the cycle, and the cycle's other members nest beneath it, so the entry is not also its manager's child and the tree ends. When an agent beneath the cycle comes first in that order, it becomes a root too, and so does the next unreached agent, until all are reached. Each agent is drawn at the first place a walk of the roots, oldest first, reaches it, so such an agent stays a root only when no older root's tree reaches it first. A cycle member and a self-managed agent are not orphans: their manager is listed. Remote nesting is drawn to a maximum of eight levels. Connectors span all visible roots under one header. Remote agent rows are drawn by the local row's presenter, in the local layout (§11.3): `<connector>[⚠ ]<icon> [★ ]<name>  <state>  <age>`, plus `  <model>  <summary>` when the tree is wider than 60 columns. The icon and summary are the peer's (§20.4), the name is the nickname or id, the age is counted from `createdEpoch` (clamped to between 0 and now, so a skewed or hostile clock draws `0s` rather than a negative age), and a missing model shows `—`. `⚠` marks a remote agent that names a manager its peer does not list in that repo, as it marks a local orphan; a hidden repo coordinator counts as listed. Remote agents appear in italic. Their rows share the local rows' name, state and age columns, so every state in the tree starts at one column at any width. A state's color is looked up only as an own entry of the state color table, on local and remote rows alike, so a peer state such as `constructor` or `__proto__` is drawn as text in the unknown color. A remote state widens the state column to at most 16 cells and is cut to it. Remote and peer rows are laid out exactly as local rows are: when a row is wider than the sidebar it is cut at the right edge, never by moving its state column. Unreachable peers keep their last rows, dimmed and italic, with the state uncolored. Remote text is sanitized at the wire boundary and truncated to the available terminal columns.

The V filter applies to the whole repo. Running-only hides stopped agents, local and remote alike, except a stopped manager with a non-stopped descendant, which stays for context; one predicate decides both kinds. The surviving descendants of a hidden agent attach to their nearest visible ancestor. Selected rows keep their existing carve-out. A shared header's agent, running and non-stopped flags count the remote rows that show beneath it, as well as its local agents; these flags feed the V filter's empty-repo rule. A header with no visible agents follows the local empty-repo rule, including local path pins and remote registry-name pins. Favorites includes remote favorites, the agents whose manager chain reaches one and the selected-row carve-out (§17.1). Teams shows local rows. The `@` jump offers every agent, local and remote, whatever the V filter and Favorites hide from the tree (**The `@` jump** below).

**The `@` jump.** The jump's list (§17.3) holds the local system coordinator, the local repo headers (a shared header is one), then the agents, local and remote, in the order the tree shows them with no view filter on: neither the V filter nor the Favorites view narrows the list, and choosing a row either one hides selects it, which shows it (the selected-row carve-out). A remote agent's item has a local agent's columns: `<peer>/<repo>/<id>`, the repo by its registry name as the other remote dialogs name it, so a local and a remote agent with the same id read differently, then its nickname, which is searchable, the two cut together to 80 cells, since the wire cleans the id, repo and nickname without capping them; its state, cut to the shared state column and padded to it; its age, counted from `createdEpoch` as on its row; and its summary excerpt (§20.4). A remote state widens the shared column to at most 16 cells, as in the tree. The cuts apply to the drawn item only. Typing filters a remote agent's item by its search text: its `<peer>/<repo>/<id>`, nickname, state and summary as the wire cleaned them, uncut, so long machine and repo names that cut the id and nickname from the drawn item do not hide it from a search by either. The local items are drawn uncut, so each one's search text is the item as drawn, and they match what they matched before. The other fuzzy dialogs search their drawn items. Remote-only repo headers and peer coordinators are not listed. Choosing a remote agent selects its row through its agent handle, looked up again by peer id, repo registry name and id, so it lands on that row even when a poll replaced the row or renamed the peer while the list was open; then, as for a local agent, the Agents tree takes focus and becomes the selection source, the Teams tab switches to Agents, and the right pane shows AGENT LOG. When the row is gone by then, the notice reads `Agent <peer>/<repo>/<id> not found in tree` and nothing else changes.

Both header kinds have the same machine-independent key. Local and remote agent keys retain their machine and original registry name (§17.1). Navigating or refreshing the tree preserves selection by key, with the local path tie-breaker. J/K use the combined repo as their navigation group. A shared header is a local `repo-header`. A remote-only header, a remote agent and a paired system coordinator each produce a remote selection with the action guard below.

**Peer coordinators.** The Agents tree shows one selectable child beneath the local system coordinator for each paired machine. Each row has the machine name in italic and the link status: green `connected`, yellow `connecting`, or red `offline`. The link status sits in the tree's state column and the duration in its age column, so both line up with the local coordinator's and agents' state and age. While any peer row shows, the state column is sized for `connecting`, so the tree does not shift when a link connects or drops. A connected row shows only `connected` and how long the link has been up (`44s`, `5m`, `2h`, `3d`), counted from the first successful poll after the last connect. Offline rows are dimmed and show the age of the last successful poll when known (`2m ago`). Rows that are not connected add the last reported coordinator state after the age. The info panel shows `Machine: <name> · <connected|connecting|offline>` and the coordinator's state, or `unavailable` when a connected peer reports none. The action guard below also covers these rows. The capture has a text input for its system coordinator.

Selecting a remote agent or peer coordinator immediately requests its capture and refreshes it about every two seconds, with at most one pane read outstanding for that peer. Until the first reply the pane reads `Waiting for tmux output...` on a remote agent and `Waiting for output...` on a peer coordinator, the texts of a local agent's pane and of the local coordinator's. Moving off the row stops polling. Opening a dialog pauses reads until the dialog closes. Results from the previous selection or a covered pane are discarded. At the 30-second deadline the read requests cancellation of its own stream. The request owner gives the receive half 750 ms to stop. A settled stop releases the slot and the pane reports a timeout. If the stop is still pending, what happens depends on the keep rule of §20.4 **Slow links**: whether a transfer with that peer is running and has reported progress within its window (60 s by default, 70 s for an outgoing agent type publish), or this machine's `watch-log` or `move-bundle-fetch` reply to that peer ended ok within the last 60 s. When neither holds, the owner closes the shared connection, releases the slot, and the pane reports a timeout; agent polls and remote starts continue once the poller redials. While either holds, the connection stays open and the read keeps waiting for its late reply and holds the slot, so no second read starts meanwhile. The read checks again every 30 s: a late reply is shown as the capture, and once neither holds the owner closes the connection and the pane reports a timeout, as above. A failed read leaves the last capture on screen with an error line. The next success clears the error. When the host replies that a remote agent's session is unavailable (§20.4), the pane shows a local agent's no-session panel: the agent id, its state, `No active tmux session`, and `Agent has stopped or been archived.` when the state is `stopped`. The local panel's `Session: <name>` line is left out, since the session name stays on the agent's machine, and the state's color comes only from its own entry in the state color table, as on the row. A failed read after that keeps the panel with the error line, as for a capture. Outbound reads use the same startup human-caller decision as remote starts. When it denies, the pane displays the reason and sends no request. The feature is available only in `ib watch`.

**Remote selection.** The info panel draws a remote agent with the local agent panel's renderer, from the fields its machine sends, never from a local `Agent`. Its first line is `Machine: <paired name> · <link status>`, with the same colored word as the Peers tab (§20.4). Then come every local agent's lines, in the local order: the CLI, Watchdog, Tmux and optional Sandbox proxy lights (the CLI's label from the agent's `model`, as for a local agent) and Git Status (§11.4), from its machine's `agent-probe` answer (§20.4); `Full id:` (with the peer's clean name, §17.1, and the same width handling as §11.4); `Nickname: <nickname>` when set; `Type:` and `Model:` (`—` for either field when the peer sends none); `Sandbox:`, from the agent list's `sandbox` (§20.4); the Paths lines (one per non-empty list, else `Paths: runtime roots only`), from the `agent-probe` answer's `paths`; `⚠ Manager not found: <manager>` when its row is marked `⚠`; and `Summary:` with the peer's excerpt wrapped beneath it when it is not empty. The dashboard sends `agent-probe` only while the agent is selected, no dialog is open and the info panel shows it, and never under the startup caller decision's denial: at once when the agent is selected or a dialog closes, then every 3 seconds, the local Git Status probe's interval, with at most one outstanding. TREE does not pause it, since the info panel then takes the whole sidebar. Each probe goes in the agent's queue with its right-pane reads (below) and checks as it starts, also after waiting there, that its agent is still selected, no dialog is open and the sidebar's last draw showed the info panel. Until the first answer, the lights and Git Status are grey (unknown), Git Status without parentheses, and the Paths lines are one `Paths: unknown` line, its value grey like an unknown light. They go back to that after a failed probe, as the lights go grey after a failed local git probe; a failure shows no reason. A probe the check stops, or one the agent's machine refuses as busy (`busy, try again`), changes nothing: the lights, Git Status and Paths stay as the last answer drew them, and the next tick probes again. In an answer the CLI light can be grey when the agent's machine could not read the CLI's start time before the probe was stopped (§20.4 **Agent probe**). A valid proxy PID and enabled sandbox show a Sandbox proxy row, with a grey dot when the peer only reports its PID. A failed probe removes the proxy row until an answer provides its PID again. Each selection change greys them, Paths included, until the new agent's first answer, and an answer that arrives after another row is selected is dropped. Every line is cut to the panel's width. A remote-only header shows the first peer's name, the repo name and the number of agents across reporting peers. In split layouts the center pane shows the selected agent’s read-only output or `Remote repo on <peer name> (read-only)` for a header. On a remote agent the right pane draws every mode with the local mode code, as on a local agent. The full-width modes (DIFF, DENIALS, ERRORS and QUESTIONS) replace the split view with the normal full-width pane, whose title names the agent as the split title does where a local agent's shows its id: the capture is not read while one shows, and `;`/`l` scroll the right pane. The split modes (AGENT LOG, WATCHDOG LOG, PROXY LOG, INITIAL PROMPT and STATUS) sit beside the capture, and `;`/`l` scroll both. DIFF, STATUS, the three logs and DENIALS read the agent's machine (`agent-diff-text`, `agent-status`, `agent-log` and `agent-denials`, §20.4) by the local loaders' rules. DIFF and STATUS are read once per selection, and again on `d` and `g`. A log reads the file's size first, and a window only when the window it holds no longer covers the view or the size changed; it does so on selection, scroll and resize, and WATCHDOG LOG and PROXY LOG also on every watcher update (every 2 seconds) while they show. AGENT LOG, which a local agent loads on selection whatever the mode, is read when it first shows for the selection. DENIALS reads `agent.log`'s size on every watcher update and the denials again only when it changed. Nothing is read for a mode that is not showing, while a dialog is open, or while TREE shows the expanded tree; closing the dialog reads at once. Each request checks this as it starts, also one that waited for another read and one that follows a log's or DENIALS' size read: its agent is selected, the right pane shows the mode the request serves, no dialog is open and TREE does not show the expanded tree. A request the check stops is skipped, not failed: it reads nothing, shows no error, caches nothing and leaves the mode's content as it was, and the mode's next load (the mode shown again, a watcher update, the dialog closed) reads. A read the agent's machine refuses as busy (`busy, try again`, §20.4 **Agent right-pane reads**) is skipped the same way: DIFF and STATUS stay `Loading diff...` or `Loading status...` rather than showing `Error loading …`, a log and DENIALS keep what they show, and the mode's next load reads; for the prompt that is its next 5-second read. Each agent's reads go one at a time, INITIAL PROMPT's prompt reads and the info panel's `agent-probe` (above) among them: a read that arrives while another for the same agent is outstanding waits for it. A read's result is shown only while its agent is selected; one that finishes after another row is selected is dropped. DENIALS' header counts the whole log from the reply, and when the reply carries fewer entries than it counts (§20.4), a `Showing the newest <n> of <total>` line follows the header. A failed DIFF or STATUS read shows the local `Error loading diff: …` or `Error loading status: …` text. A failed log or denials read keeps what the mode shows; with nothing shown yet, the mode shows the reason in red. That mode has loaded nothing, so its next load reads again, AGENT LOG's included (the mode shown again, a watcher update while it shows), and a success replaces the reason. The startup caller decision's denial is such a failure. ERRORS shows this dashboard's own list, its errors and orphaned local tmux sessions, as on a local row, and its keys act on that list (Read-only guard). INITIAL PROMPT shows the agent's prompt as a local agent's is shown, with `Loading prompt.txt...` before the first answer. The dashboard reads the prompt (`agent-prompt`, §20.4) only while INITIAL PROMPT shows that agent, with no dialog open: at once, then every 5 seconds, in the agent's queue with the other modes' reads and checked as they are when it starts. It caches the last prompt read for each agent for the life of `ib watch`, so returning to an agent shows its prompt at once, and a failed read keeps a cached prompt; with none cached, the failure's reason is shown. A skipped prompt read shows nothing and keeps the cache. A remote-only header's right pane shows `Not available for remote agents`. Highlighting a new remote agent in TREE opens its screen with the tree in the sidebar. Cycling back to TREE shows the expanded tree and pauses the pane read. Local tmux, git and right-pane loaders receive no remote target: the right pane's loaders read a remote agent through its own reader, never through a local agent. The one local tmux call a remote agent row makes is the client check on this machine's own `ib-remote-…` session for it (Read-only guard, `C`, below).

A recorded coordinator launch keeps both the local and peer views on the coordinator pane when another pane is selected. When neither launch record exists, both views follow the selected pane.

**Read-only guard.** Remote selections allow j/k, J/K, arrows, Tab and Shift+Tab, pane resizing with brackets and braces, tabs 1/2/3, the tree filter `V`, pane cycling with p/n, the mode jumps (`d`, `e`, `g` and the command palette's mode entries other than QUESTIONS, which follows `q`; they reach the modes p/n cycle through), the @ jump (which lists remote agents too, **The `@` jump** above), help, the command palette, Peers and quit. They also allow the keys that do not act on the selected row: `a` (New Agent), `h` (Setup, with every tab), `A` (add repo), `T` (create team), `E` (cross-repo send) and `H` (re-check repo health). On a peer coordinator, resize keys show “resize from a local row” and leave the saved layout alone. Selecting a peer coordinator leaves TREE and shows its capture with the sidebar tree visible. Pane cycling and mode jumps show “view mode is fixed for remote coordinators”. On both agent and coordinator panes, `;` scrolls back and `l` scrolls toward the newest output. The history requested is the pane's height plus its scroll offset plus ten lines (§20.4), and when scrolling or a resize changes it, the pane reads at once, as a local pane does, instead of at the next refresh; with that peer's read still outstanding, the new read starts as soon as it settles. Until the larger capture arrives, the pane keeps the offset asked for and shows the top of the capture it has. While scrolled back, the capture's last row reads `── ↓ N lines below ──`, as on a local agent's tmux pane, above the error line when one shows. Leaving the row focuses the displayed sidebar tree and uses the normal view for the new selection. Its error line stays visible while scrolling. The `.` key uses the local Favorites and pin behavior (§17.1). `a` opens the New Agent form for the row's repo: a remote-only header's or a remote agent's registry name, with this machine offered when that name is registered here; on a peer coordinator, the first registered local repo, as on `@system`. A remote-only header also accepts `c` for Clone here. On remote agent and coordinator rows, `s` opens the same `Send message to <peer>/<target>:` dialog as a local row. A remote agent's dialog has the `To:` field (below), a peer coordinator's does not. Both dialogs have [Send Esc]. The button closes the dialog and asks the peer to send Escape to the selected session (§20.4 **Remote Esc**). The result reads `Sent Esc to <peer>/<name>` or `Failed to send Esc to <peer>/<name>: <reason>`, using the dialog's name for the recipient (nickname, agent id or `@system`). The dialog is frozen while the send looks for attachments, and Esc then cancels it. It closes as soon as the send is pending, since the peer accepts only after the whole transfer: from then on the header alert carries the send, and Esc on the row cancels it until it is fully written. A send that fails or is cancelled after that brings the dialog back with its draft, unless another dialog is open by then, when only the failure notice shows. Tab visits the message editor and Send control; on a remote agent they sit at the bottom of the center pane, under its capture, as on a local agent, and on a peer coordinator they span the full width under its capture. On a remote agent and a peer coordinator alike, as on a local row, the capture's own input box is trimmed and the CLI's status lines from below it sit under the editor. A remote agent's capture is sliced by the detector for the CLI its `model` names (§20.4), Claude's when the peer sent no model or one this build cannot parse, as for a local agent; a peer coordinator's always by Claude's. Dashboard sends use the startup human-caller decision and show its denial reason. Each pending send shows `sending to <target>…` in the header alert, after the transient notice that incoming messages and completions use, so a transfer never adds a row or shifts the layout. Acceptance clears the submitted draft and displays the result. Failure retains the draft for that row. For attachments the pending entry shows the bytes written to the link and the total. Once the whole request is written it shows `waiting for <peer> to confirm` instead: a write completes once QUIC buffers it, so the last bytes can still be in flight, and only the peer's reply, sent once the message is in the recipient's queue, completes the send. Esc acts on the newest pending request for the selected peer and wire target, ahead of any fan-out (below): it cancels one not yet fully written; a written one shows no `Esc: cancel`, and Esc shows `Cannot cancel: waiting for <peer> to confirm`, since aborting it would only leave its outcome unknown. Each inbound transfer shows its byte count in the header alert too. The transfer Esc acts on is listed first, and a long alert ends in "…" before the header's indicators. Ctrl-T selects a receipt, and Esc cancels the selected receipt until queue commit begins. When the message names existing regular files on this machine, /tmp files included since the peer cannot read this machine's /tmp, a `Send as attachments to <machine>:` dialog (the multi-select dialog of a local send) lists them before the send is pending. The dialog lists each file once, under its first spelling in the message. A checked file is sent as an attachment, and the peer rewrites each of its spellings to its own copy where the spelling is bounded by whitespace or the text's ends; one followed by punctuation (`see /x/shot.png.`) arrives as typed, and the appended `Attachments copied to this machine:` list names the copy. An unchecked file is sent as raw path text. Every listed path starts unchecked, as in a local send, wherever it is. A relative reference resolves from the local checkout (§4.1.2). Directories, relative references without a local checkout and missing paths are not offered and stay raw text. A missing path is never an error: with the same checkout path on both machines it can name the peer's own file. Esc on the dialog sends nothing, keeps the draft and shows `Send cancelled`. A dialog open under it, the `s` dialog or a question's answer dialog, comes back when it closes: the `s` dialog then closes once the send is pending, and the answer dialog stays frozen while the send waits. A message with no such file opens no dialog. On remote agent rows, `o` opens the diff and `O` the diff against the agent's manager's branch (§20.4 **Remote agent diffs**, and **`O` on a remote agent** below). `N`, `!` and `r` nickname, nuke and reassign the agent on its machine (**`N`, `!` and `r` on a remote agent** below), and `S` saves a snapshot on its machine and a copy here (**Remote snapshots** below). `w`, `G` and `t` stay local: `w` and `G` open this machine's files, and teams are machine-local. The `m` key runs the peer’s merge check and opens the local merge confirmation with its keep checkbox. `x` opens the retire confirmation. `P` opens the pause confirmation; on a row its peer reports `stopped` it shows the local refusal instead and sends nothing. `R` resumes immediately. `b` reads the agent's spawn capability from its machine (§20.4 **Remote permissions**), then opens the local `b` dialog, titled `Add permission to <peer>/<repo>/<id>:`: Enter adds the typed entry, and Tab then Enter or Space flips sub-agent spawning from the capability read. An empty entry (`Permission add cancelled`) or one with disallowed characters is handled here and sends nothing. The dialog closes at once, and the peer's answer becomes the local dialog's notice: `Added <entry> to <peer>/<repo>/<id> allow list`, `Enabled|Disabled sub-agent spawning for <peer>/<repo>/<id>`, `Added <entry>, but notify failed: <reason>` or `Toggled spawn for <peer>/<repo>/<id>, but notify failed: <reason>`, or the peer's refusal (`Already in allow list`) or error as sent. A failed read shows its reason; a read answered once another dialog is open or another row is selected opens nothing. `q`, or the command palette's QUESTIONS entry, shows the agent's questions, and while they show, Enter, Esc and `g` act on them (Questions below). In ERRORS, `c` clears this dashboard's errors and Enter kills an orphaned local tmux session, as on a local row: both act on this dashboard's list, not on the agent. A pending coordinator Escape shows `send-esc <peer>/@system…`. Each pending agent command shows `<action> <peer>/<repo>/<id>…` (`merge-check` for `m`'s check, `permissions` for each of `b`'s requests, `send-esc` for [Send Esc], `nickname`, `nuke` and `reassign` for `N`, `!` and `r`, `reassign` for its candidates read too, and `snapshot` and `snapshot-note` for `S` and its note) in yellow in the header alert, after the transient notice and the transfers, until the result arrives, so it never adds a row either. `C` (and its palette command) opens a terminal on the remote agent: when no local tmux session `ib-remote-<peer short id>-<repo>-<agent>-<hash>` exists (the repo's registry name with characters outside `[A-Za-z0-9_-]` as `_`, and the first 8 hex characters of the SHA-256 of the exact `<repo>/<agent>`, since agent ids repeat across repos and both parts may contain `-`), it starts one detached, running `ib peer attach <peer id>/<repo>/<agent>` as separate arguments (no shell), then opens the session in Ghostty as `C` does for a local agent. A running session is reopened, not started twice. Without Ghostty the notice names the session to attach to. The `ib-remote-` prefix is outside the agent prefix, so orphan cleanup ignores it. The session ends when `ib peer attach` exits (§20.4 **Remote terminal**). Unlike a local agent's `C`, closing the Ghostty window detaches only the local tmux client: the session, and so the remote attach, keeps running, and the remote agent's window keeps that client's size until the user detaches from the remote tmux or the link drops. That is why, while the local session has an attached client, the remote agent's pane shows a local agent's `[opened in terminal]` panel instead of its capture: the agent id, the `ib-remote-…` session name and `[opened in terminal]`, centered. As for a local agent (§13.8), the dashboard checks for a client when the row is selected and then every 3 seconds while one is attached, and after `C` every 3 seconds while the row stays selected, so the panel appears once Ghostty's client attaches without selecting the row again; unlike a local agent's session, this one is never resized on detach. Remote coordinators retain their existing guard. Outside the editor, the guard refuses other actions before dispatch, including palette actions. A local header with remote children retains every local action; there `c` stays the ERRORS-mode "clear errors" key.

**`N`, `!` and `r` on a remote agent (plan Phase 10).** On a remote agent that is not a repo coordinator, `N`, `!` and `r` and their palette commands do what they do on a local agent, with the local dialogs and notices naming the agent `<peer>/<repo>/<id>`, and each change is made on its machine (§20.4 **Remote nickname, nuke and reassign**). `N` opens `Nickname for <peer>/<repo>/<id> (empty to clear):`, pre-filled with the nickname its machine last reported, else empty, and filtered as locally; it ends with `Nicknamed <peer>/<repo>/<id> "<nickname>"`, `Cleared nickname for <peer>/<repo>/<id>` or `Nickname failed: <reason>`. `!` opens the red `FORCE KILL <peer>/<repo>/<id>? This cannot be undone.` confirmation with Cancel focused, and ends with `Nuked <peer>/<repo>/<id>` and its teardown warnings, if any, in the cleanup-warnings dialog, or `Nuke failed: <reason>`. With no agent selected, `!` still offers this machine's nuke-all, which never reaches a peer. `r` first reads the candidates from the agent's machine, then opens the local picker, `Reassign <peer>/<repo>/<id> to:` with `(No parent - make root)` first and the candidates in that machine's picker order. A failed read shows its reason, and a read answered once another dialog is open or another row is selected opens nothing. A pick ends with `Reassigned <peer>/<repo>/<id> → <manager>` (`root` for no parent) or `Reassign failed: <reason>`, the agent's machine refusing a parent that changed meanwhile. Each request is a pending command, `nickname`, `nuke` or `reassign` (the candidates read and the change alike), refused under the startup caller decision in the lifecycle wording (`Only a human can reassign an agent on another machine`); a refused or failed change is its `… failed: <reason>` notice, not `Error: …`. A remote repo coordinator refuses all three as read-only.

**The `s` dialog's `To:` field (plan Phase 12).** A local agent's `s` dialog (a team member's selection included) and a remote agent's show `To: <choice> ▾` above the text, where a local agent's dialog had a dim `[ALL] Ctrl-A: send to all` line. The choices are `this agent` (the default), `all agents`, `local agents` and `remote agents`. The repo coordinator's, the system coordinator's, a peer coordinator's and a team's `s` dialogs have no field. Tab cycles from the editor through Cancel, Send, [Send Esc] and `To:`, then returns to the editor. On the field, Enter or Space opens the list. In the list, j/k or the arrows move, Enter commits, Esc collapses it without closing the dialog, and Tab or Shift+Tab collapse it and move focus. Ctrl-A cycles the choice from any focus. While a send is in flight the field is frozen with the rest of the dialog. `this agent` sends as before, to the local or remote agent alone.

- **Who each choice reaches.** Recipients are read when Send is pressed, from the unfiltered lists, so V and Favorites do not change them. `local agents` is every non-archived agent with a tmux session in the watcher's full agent list, across repos: every agent the tree draws, a manager cycle's members, a self-managed agent and a repo coordinator's children included (see **Rows and navigation** above). `remote agents` is every agent of a connected peer whose state is not `stopped`, in every peer repo. Repo coordinators are left out on both sides. `all agents` is both. Each recipient is keyed by its full id, `<machine>/<repo>/<agent>` for a local one and `<peer id>/<repo>/<agent>` for a remote one, with the two kinds kept apart even when a peer has this machine's name, so one id in two repos or on two machines is two recipients.
- **Refusals.** While the startup caller decision denies remote sends, All and Remote are refused before any path dialog or delivery, local recipients included, with the remote-send denial notice, and the dialog keeps its draft. Local stays usable. A choice that reaches nobody sends nothing, closes the dialog and shows `No active agents to send to` (`No remote agents to send to` for Remote).
- **Attachments: one decision per Send,** made from the original text before anything is sent. Paths resolve once, against the selected agent's checkout on this machine: for a remote agent, this machine's repo of the same registry name, matched ignoring case; without one, relative references are not offered (§4.1.2). One picker, which replaces the frozen `s` dialog and puts it back when it closes, lists each candidate file once, every row unchecked. It is titled `Copy paths to /tmp:` when the recipients are all local, and `Send as attachments to N remote agents (B bytes):` otherwise, B being the checked files' sizes times N, since each remote recipient gets its own copy. A checked file reaches local recipients as one local copy (a /tmp file as it is, which a local agent can read) and remote recipients as an attachment, /tmp included, staged once and streamed to each from that staging. The staging is removed once the last remote recipient finishes. Each Send makes its own local copy: it stays once a local recipient of that Send accepts a message that refers to it, as for a local send (§4.1.2), and when none does (each failed, was cancelled, or was stopped at shutdown) it is removed after the last local delivery ends. A shutdown that reaches its exit budget first leaves both behind (**Shutdown** below). Cancelling the picker sends to nobody, brings the dialog back with its draft and shows `Send cancelled`.
- **Dispatch.** Local recipients are sent in order. Remote recipients go one at a time per peer, matching the receiver's one attachment transfer per peer (§20.4 **Message sends**), with at most two peers at once. A `busy, try again` reply puts that recipient back at the end of its peer's queue, and it is tried again no sooner than 2 s later, so the peer's other queued recipients go first; after its third try it is failed. A fan-out with remote recipients is one entry in the header alert, with the transfers: `sending to N agents… k/N`, then ` B / T bytes` for attachments (T is one copy's bytes times the remote recipients), then `  Esc: cancel` while Esc would cancel something. Its member sends never show as entries of their own. The dialog closes once that entry shows. Until then it is frozen while the send looks for attachments, and Esc in it cancels the send, as for a single remote send: nobody is sent to, the dialog keeps its draft and the notice is `Send cancelled`. A local-only fan-out shows no entry and keeps the dialog frozen until it ends; Esc in the dialog then cancels its remainder.
- **Outcomes.** Each recipient ends **accepted**, **failed** (refused, an error before the request was written, or `busy` after the third try), **cancelled** (Esc before it was fully written, or before it started) or **unknown** (written, but the acknowledgement was lost). The notice reads `Sent to A agents (L local, R remote)`, then `, F failed`, `, C cancelled` and `, U unknown — check <first>…` when there are any, `<first>` being the first unknown recipient as `<peer>/<repo>/<id>`. It is an error when any of F, C or U is nonzero. A, L, R and U count every Send of the same draft, since a retry never resends those; F and C count this Send.
- **Retry.** A Send of the same draft goes only to the recipients that are neither accepted nor unknown, so failed and cancelled ones are resent. Unknown ones are never resent, since that could deliver twice. An edited draft goes to everyone. When every recipient is already accepted or unknown, Send sends nothing, closes the dialog and shows the notice.
- **Close and comeback.** The dialog closes only once no recipient is failed or cancelled. Otherwise it stays, or comes back when it had closed, with its draft, its choice and its retry ledger, unless another dialog is open by then, when only the notice shows. A single local send does the same: its `Copy paths to /tmp:` dialog puts the frozen `s` dialog back when it closes, so a cancel shows `Send cancelled` with the draft, and a failed send leaves the dialog with the draft. A question's answer dialog and the inline input field keep their own behavior.
- **Esc.** With no dialog open, Esc acts on the first of these: a Ctrl-T-selected receipt; a single pending send for the selected row; then, on any row, the newest fan-out in the header alert, and only that one. On it, Esc cancels the queued recipients and the in-flight ones not yet fully written; the written ones run to their outcome. When everything left in it is written and unconfirmed, Esc shows `Cannot cancel: waiting for <peer> to confirm`. Esc never reaches past the newest fan-out to an older one, even one with recipients left to cancel; the older one is the newest once the newest is done. When the newest has neither, as when only a local send is in flight, Esc does not act on a fan-out. The newest fan-out's entry shows `Esc: cancel` only while Esc would cancel something in it.
- **Shutdown.** Dashboard shutdown stops every fan-out from the moment Send is pressed, whether or not its entry shows. It lets an attachment search still running finish, closes the picker and stops the staging, so a fan-out not yet sending sends to nobody. It cancels the recipients not started yet, local ones included, and aborts the remote ones in flight, written ones too, whose outcome is then unknown. A local send in flight cannot be aborted. Shutdown waits for every fan-out, a local send in flight and the fan-out's cleanup included, within the dashboard's 2 s exit budget, the same budget a pending single send gets (§20.4). When the budget runs out first, `ib watch` exits without waiting further. The remote staging the fan-out leaves is an outgoing snapshot owned by the exited process, so the endpoint lock owner's sweep removes it at the next startup or 30 s check (§20.4: a dead PID or a mismatched start time permits immediate recovery). Its local copy stays until OS cleanup, as a queued local send's copy does (§4.1.2), even when no local recipient accepted it.

**How the guard decides (plan Phase 6).** Every dashboard key and every command-palette entry runs one action of the dashboard's action table, and each action needs one capability. The guard refuses an action unless the effective selection has that capability, so it stays default-deny: an action whose capability a row does not list is refused there, and an action added later reaches no remote row until that row's set lists its capability. A key that runs no action counts as editor input: a local row passes it on, and a remote row, which never has that capability, refuses it with `Read-only remote agent`. An agent row's set comes from its agent handle, the one object the handlers act on, local or remote, so no handler is given a local agent for a remote row. A local row of every kind (agent, repo header, system coordinator, team anchor or member, no selection) has every capability, and its handlers decide what each key does on it, as before. A remote agent has the keys listed above; a remote repo coordinator has them without `o`, `O`, `m`, `x`, `P`, `R`, `b`, `N`, `!`, `r` and `S`; a remote-only header and a peer coordinator have their own sets. A key that means different actions in different contexts resolves to one of them before the guard runs: `c` is Clone here on a remote-only header and "clear errors" elsewhere; `g`, Enter and Esc act on the questions list while it shows; `.` pins a header and favorites an agent. The footer hints and `?` help come from the same table.

**`O` on a remote agent (plan Phase 10).** On a remote agent, `O` and its palette command diff the agent against its manager's current commit, as on a local agent. The dashboard fetches the agent's worktree and the manager's tip from its machine and opens the diff tool on a local copy (§20.4 **Remote agent diffs**). It refuses as `o` does, before any request: without a configured diff tool, without the peer service (`Remote diffs are unavailable`), with the startup caller decision's denial as its reason, and without this machine's repo of the same registry name (`Open diff needs <repo> on this machine`). The agent's machine refuses with the local `O`'s notices (`Agent has no manager — use 'o' to diff against main`, `Manager branch agent/<manager> not found — manager may have been merged or retired`, `No changes to show — diff is empty`), or with `busy, try again` while its reads are at their caps, and each is the notice. When this machine's repo lacks the merge base, `O` pulls it, under the same conditions, and makes the copy once more, as `o` does. Once the copy is ready, the tool opens in it with `agent/<manager>` or `shared-checkout`. The notice names the base as it does locally, using `agent/<manager>` or `shared checkout HEAD`. A remote repo coordinator has no `O`, as it has no `o`. Like `o`'s, `O`'s request to the agent's machine is not a pending command in the header alert (only a pull for a missing merge base, `pulling <repo>…`, shows there), and it does not wait in the agent's read queue, so while it runs the agent's next right-pane read or probe can be refused as busy, and is skipped as such a refusal is (**Remote selection** above). As locally, one `o` or `O` gets ready at a time (`Diff tool is already launching`).

**Footer.** A remote row's footer is the local footer of its layout, in the local order and wording, without the hints of the actions the row refuses. A remote agent and a peer coordinator use the agent layout: `j/k: select`, `J/K: repo`, `;/l: scroll`, `p/n: pane`, `q: questions` (with its count), `s: send` and `m: merge` on the first row; the clock, `@: jump`, `/: commands`, `a: new agent`, `?: help`, `h: setup` and `x: retire` on the second. So a remote worker's footer is a local agent's, a remote repo coordinator's has no `m: merge` or `x: retire`, and a peer coordinator's has no `p/n: pane`, `q: questions`, `m: merge` or `x: retire`. A remote-only header uses the repo-header layout (the same first row without `s` and `m`; the second row with `A: add repo` and `f: fix` in place of `x: retire`) without `;/l: scroll`, `q: questions` and `f: fix`, and it ends with `c: clone here`: only a remote-only header can clone, so no local footer shows that hint. The hints that only the remote footers used to show have left the footer: `1/2/3: tab`, `V: filter`, `[ ] { }: resize`, `I: peers tab`, `C: terminal`, `o: diff`, `R/P: resume/pause`, `.: favorite` and `.: pin`, and with them the rule that `a: new agent` and `h: setup` came last and only whole. Their keys work as described above, and `?` help lists all of them except `{`/`}`, the height resize of §13.3.1, which it never listed; it lists `C` as a remote agent's terminal and `c` as Clone here.

**Remote snapshots (plan Phase 10).** `S`, and the palette's `debug snapshot — S`, work on a remote agent that is not a repo coordinator; a remote repo coordinator and the other remote rows refuse them read-only. The agent's machine saves the snapshot (§20.4 **Remote snapshots**), its wrapped body at this dashboard's center-pane width (clamped to 17–1000), read when the key is pressed as a local `S` reads it. 17 is the narrowest center pane a dashboard draws (its 140-column minimum terminal with the widest, 120-column sidebar), so the width sent is the pane's own whenever the dashboard is drawn. The request is a pending command, `snapshot <peer>/<repo>/<id>…` in the header alert, under the startup caller decision (`Snapshot error: Remote snapshots are disabled …`), and one at a time per agent with the other commands. When it answers, this dashboard writes its own copy of both bodies into its own `~/.itsybitsy/snapshots`: the unwrapped body as the machine sent it and the wrapped one wrapped here at the width it sent, by the local code, its wrap sharing the event loop as the host's does. The copy and its note are written as the host writes its files (§20.4 **Remote snapshots**, Writes): staged under hidden names created exclusively, then renamed into place, so a FIFO or a symlink at one of their paths in this machine's snapshots folder is replaced, never opened or followed, and cannot hold the dashboard. The folder is walked by the host's rule (§20.4 **Remote snapshots**, Folders), from below this machine's `~/.itsybitsy`: with `~/.itsybitsy/snapshots` a symlink or not a directory, the copy is refused with `Snapshot error: Snapshot directory is not a plain directory` and the copy's note with `Note save error: Snapshot directory is not a plain directory`, the machine having saved its own snapshot or note all the same, and nothing is written through the link. The copy is named `<peer short id>-<repo>-<agent id>-snapshot-<timestamp>-<state>-unwrapped.txt` and `-wrapped.txt` from validated values only: the paired machine's id, the repo's registry name with characters outside `[A-Za-z0-9_-]` as `_` and the agent id (each cut to 64 characters, an id that is not a valid agent id refused before any request with `Snapshot error: Invalid remote agent id`), this dashboard's own timestamp, and the reply's state when it is one of the agent states, else `unknown`. Nothing from the reply is part of a path. Then the local notice and note dialog show, naming the copy: `Snapshot saved: snapshot-<timestamp>-<state> (state: <state>)` and `Note for snapshot-<timestamp>-<state> (empty to skip):`, the copy's file names after their prefix, as a local notice names the local files. They name the copy, not the machine's snapshot, because the copy is the file this user can open here and its name holds no peer text. An answer that arrives after another dialog opened or another row was selected still writes the copy and shows the notice, but opens no note dialog. A submitted note is a second pending command, `snapshot-note <peer>/<repo>/<id>…`, which sends it to the agent's machine under that machine's snapshot name and then writes this dashboard's own `<prefix>-snapshot-<timestamp>-<state>-note.txt` next to the copy; the notices are the local ones (`Snapshot + note saved: …`, `Snapshot saved: … (no note)`, `Note save error: <reason>`), and a note the machine refuses writes no note here. A machine that captured nothing shows the local `No tmux output captured`; any other failure shows `Snapshot error: <reason>`.

**Clone here.** `c` on a remote-only header clones the repo onto this machine and registers it. Its `remoteUrl` and `relPath` come from the first peer, in `peers.json` order, that reports a URL for that registry name; the first peer of all still supplies the display name. A registry name that is not a valid repo name (`isValidRepoName`) gets the notice `Will not clone: <peer> reports a repo name that is not valid here`, so peer text never reaches the title or the destination. With no URL, a notice says `<peer> reports no remote for <repo>` and no dialog opens. A URL the grammar below refuses gets a one-line notice with the broken rule first and the URL last, since a notice is cut at the terminal's width, e.g. `Will not clone: an email-style ssh user is not supported (ssh://jane@…)`; the rule is the form, the user, the host, the port, the path, `%`, or `%40`/`%5B`/`%5D`, and the clone itself refuses with the same text. Otherwise an input dialog titled `Clone <registry name> from <host> (<path>) via <peer> into:` opens. `<host>` is the host git will connect to, as the grammar below parses it, and `<path>` is the URL's path (`owner/repo.git`, with no scheme, user or host): the URL is untrusted peer data, and its owner is what tells a fork or a stale remote apart. The title is built at every render for the overlay's current width (the dialog's 80 columns, or the terminal's when narrower, since the overlay cuts any longer line), so even after the terminal shrinks it is never wider than the overlay allows. Its columns are allocated rather than shrunk step by step. The floor is `Clone <name> from <host> (<owner>…) into:`, with the name cut to three characters and `…` and the host cut from the left to `…` and its last 23 characters, each only when longer (a name of four characters or fewer is never cut), and `<owner>` the path's first segment. When the floor fits, the host keeps at least its last 23 characters, and the spare columns go, in this order and each part up to its full width: to the host (a smaller left-cut, so its end always shows), to the name, to the rest of the path (cut from the right), and last to ` via <peer>`, which is shown whole or not at all. So whenever the floor fits, the owner shows, and an original and a fork with another owner get different titles. When the floor does not fit, the owner is left out, and the host, then the name, get whatever is left beside the floor name and ` into:`, so the host can then keep fewer than 23 characters of its end; only when even that leaves the host fewer than two columns is the title cut at its end. The destination is prefilled and editable: `<cloneRoot>/<relPath>`, or `<cloneRoot>/<registry name>` without a `relPath`, so the peer's language folders and its exact repo folder name carry over in the peer's case and punctuation (`swift/Mantra`, not `swift/mantra`; `html/adamwulf.me`, not `html/adamwulfme`). The clone is registered under the peer's registry name whatever its folder is called, so its header joins the peer's. Submit shows `Cloning <name>…`, and one clone per registry name runs at a time. A URL is cloned only when it matches this positive grammar; anything else is refused. The three forms are `[user@]host:path` (scp-style, the colon not followed by another colon; the user-less form covers SSH-config aliases such as `gh-work:org/repo.git`), `ssh://[user@]host[:port]/path`, and `https://host[:port]/path`, which never carries a user (the sender strips credentials, so a real peer never sends one). A user is `[A-Za-z0-9._-]+` not starting with `-` or `.`. A host is `[A-Za-z0-9._-]+` not starting with `-` or `.` (so an SSH-config alias such as `github_work` works), or a bracketed IPv6 address: the text between the brackets must pass node's `isIPv6` and hold no `%` (a zone id), since git reads a trailing `:digits` inside the brackets as the port, so `git@[cafe.de:22]:o/r` would mean host `cafe.de`, port 22; brackets appear nowhere else. A port is 1 to 5 digits, in the ssh:// and https:// forms only. A path is non-empty and holds no `@`, `[`, `]`, backslash, whitespace, control or format character. `%` is refused anywhere in an ssh:// URL, and in every user and host. An https:// or scp-style path may hold it (Azure DevOps project names use `%20`), except `%40`, `%5B` and `%5D` in any case, which are refused in every form: a user's `url.<base>.insteadOf` rule (such as rewriting `https://github.com/` to `ssh://git@github.com/`, as Go's FAQ recommends) can turn such a URL into an ssh:// one, which git %-decodes into `@[`. A URL that starts with any other scheme, as git's `is_url` reads one (`[a-z0-9][a-z0-9+.-]*://`, so `file://`, `http://` and `1host://` alike), is refused, and so is `ext::` with every other `<transport>::` form. The grammar exists because git takes the ssh host from the first `@[` anywhere in the URL, path included and after %-decoding an ssh:// URL, and unwraps brackets before it splits the user from the host. Known limit: an email-style ssh user (`ssh://jane@corp.com@gerrit.example/…`) is refused. The destination's longest existing prefix is spelled as on disk (realpath), so on a case-insensitive volume a typed `myapp` that names an existing `MyApp`, or a new clone under an existing `Swift/` typed as `swift/`, registers the on-disk spelling that git and the exact path lookups see. A destination typed inside the clone root must still be strictly inside it once both are spelled that way, by a path that passes the same segment rules as a peer's `relPath` (§20.4: no `..`, and no `.git` or `.itsybitsy` segment in any case); otherwise it is refused before anything touches the disk, with `Will not clone: the destination leaves the clone root through a symlink (<target>)`, `Will not clone: the destination resolves to the clone root itself (<target>)` or `Will not clone: the destination resolves into a .git or .itsybitsy folder (<target>)`. An earlier peer's clone can track a symlink (`esc -> $HOME`, or `esc -> ../B/.git`), and a later peer's `relPath` through it (`A/esc/.config/git`, `A/esc/hooks`) would otherwise put a peer-written git config in the user's global config or another repo's `.git`. A symlink that stays inside the clone root, or a clone root that is itself a symlink, is fine; a folder under the clone root that is a symlink to somewhere outside it is refused too, even one the user made. A destination typed outside the clone root is the user's choice and is not checked. The registry checks `ib add` makes run before anything touches the disk, so a name clash leaves no orphan clone. A destination that already exists is registered only when it is a git repo whose origin matches the URL once credentials, a trailing `/` and `.git` are dropped from both (so a local origin with a token matches the peer's stripped URL); anything else there is refused. Otherwise its parent folders are created and `git -C / clone --quiet -- <url> <dest>` runs (quiet, so git's `Cloning into <dest>...` line does not push the error itself past the end of the notice; errors still print), in `/` because `git clone` first tries its URL as a local path relative to its working directory, which a peer's `relPath` could otherwise plant under the clone root (`<dest>` is always absolute). It runs with `GIT_TERMINAL_PROMPT=0` and ssh in batch mode, so an unknown host key or a missing key fails at once instead of waiting for input, and with `GIT_ALLOW_PROTOCOL=ssh:https`, so no `insteadOf` rewrite can take it to another transport or a remote helper (a user's rewrite to a helper such as `codecommit::` therefore does not work for Clone here). The user's own SSH setup is kept, in git's order of precedence: a `GIT_SSH_COMMAND` gets `-o BatchMode=yes` appended; else a `core.sshCommand` (read with `git -C / config --get core.sshCommand`, so only the global and system config count, never the local config of a repo `ib watch` was started in) becomes `GIT_SSH_COMMAND` with the option appended; else a `GIT_SSH` is left alone, since it may be plink, which takes no `-o`; else `GIT_SSH_COMMAND` is `ssh -o BatchMode=yes`. The SSH agent comes from the user's environment, since `ib watch` is unsandboxed. A failed clone reports git's stderr on one line with every control and format character removed, since ssh passes a server's stderr through and an escape in it could otherwise set the terminal title, write the clipboard or clear the screen; git removes its partial folder. A clone that cannot be registered stays on disk, and the notice says so. After a successful registration the repos reload; the next watcher refresh lists a local header with the same row key, so the selection stays on it and it becomes a shared local header.

**Questions.** The QUESTIONS pane lists the local questions first, then each connected peer's (§20.4) in `peers.json` order. A peer's question is listed only for an agent with a remote row of that peer (peer id, repo registry name and agent id), so an offline peer's questions leave the list until it reconnects. The footer's `q: questions (N)` counts both. A remote agent with a listed question renders its name in red, as a local one does; an offline peer's dimmed rows never do. With no agent selected, the pane lists every question and labels a peer's `<machine>/<agent id>:`. A selected local agent lists only its own questions, never a peer's, even when the peer's agent has the same path and id. On a remote agent, `q` shows that agent's questions, or `No pending questions for <machine>/<id>`, in the normal full-width QUESTIONS pane instead of the split view, and pauses its pane read; pane cycling into QUESTIONS shows the same view. There `;` and `l` scroll the list, not the hidden capture. Enter opens `Answer <machine>/<id>'s question:`, sends the answer as `s` does (caller decision, attachments, the pending entry, Esc to cancel until the answer is fully written, after which the dialog shows `Waiting for <peer> to confirm…` and Esc shows `Cannot cancel: waiting for <peer> to confirm`), then acknowledges the question on the peer. The dialog is frozen while in flight and keeps the draft when the send fails. An accepted answer is never resent: when the acknowledge fails, the dialog stays open with `Answered <machine>/<id>, but acknowledge failed: <reason>`, and a retry only acknowledges. Esc first acts on a pending send for the row as on the row (Read-only guard above): it cancels one not yet fully written and only reports a written one. Otherwise it acknowledges on the peer and shows `Acknowledged <id>` or `Acknowledge failed: <reason>`. A question acknowledged from this dashboard leaves the list and the red name at once and stays hidden until a poll no longer lists it. `g` selects the question's remote agent row in the Agents tree and leaves QUESTIONS.

**New Agent dialog.** Machine appears when at least one connected peer reports the selected registry name. The choices are this machine when registered here, followed by matching connected peers in pairing order. The first choice is the default. With no connected host, a remote-only header, or a remote agent whose repo is not registered here, shows a notice. Machine cycles with the same keys as Type, and Type always lists this machine’s spawnable types. On a peer, Create first looks for the prompt's attachable files with the rules of a remote send (Read-only guard above), using this machine's checkout of the same registry name, if any, as the local checkout; a remote-only header, or a remote agent whose repo is not registered here, has none. When it finds any, the same `Send as attachments to <machine>:` dialog takes the form's place and lists them. Checked files are staged and sent with the start (§20.4 **Remote starts with attachments**), and the peer rewrites the prompt to its own copies, as for a send: a spelling followed by punctuation stays as typed, and the appended list names the copy. Unchecked paths, and references the dialog does not offer, stay in the prompt as raw text. A start with nothing to attach sends the plain JSON request. The start counts as pending from Create, so no other remote start begins while the dialog is open. Esc on the dialog starts nothing, brings back the form with its draft and shows `New agent cancelled`. After the dialog, or at once with nothing to attach, the form closes and the header alert shows `starting agent on <peer>…`, with the bytes written and the total for attachments, then `waiting for <peer> to confirm` once the whole request is written, as for a send. One remote start runs at a time: until it ends, a form opened again shows `A remote agent start is already pending` and its Create on a peer is disabled. A start has no Esc cancel; dashboard shutdown aborts a pending start and removes its staged copies. Peer updates preserve the draft. If its target vanishes, the form shows the replacement and requires a fresh Create action. Create is disabled while the repo has no host. Escape dismisses a form still looking for attachments. A failure while the form is open appears inline. A failure once the start is in the header alert brings the form back with its draft and the error, unless another dialog is open by then; any other failure is a notice. Success shows `Created agent <id> on <peer>`. The receiver requests a watcher refresh immediately. The new row normally appears within a few seconds, once a successful poll retrieves the refreshed snapshot.

**Rendering.** Peer updates refresh the Agents tab, TREE mode, or a selected remote row when their visible content changes. A change in a peer's listed questions redraws the QUESTIONS list, the footer count and the red names, even when no remote row is selected. A visible Peers tab also receives link and pairing updates. A successful poll that only advances a connected peer's last-contact time does not redraw the tree.

---

## 21. Scheduled Tasks

A scheduled task starts an agent at the times a cron expression names. Each task has a target machine (this machine or a paired peer), a repo, an agent type, a prompt, a schedule and an auto-retire switch. Tasks are created, edited and deleted in the Scheduled tab of the `h` setup dialog (§21.4). A task belongs to the machine whose file holds it, and only that machine's `ib watch` fires it.

### 21.1 Store

`src/scheduled-tasks.ts`; the file is `~/.itsybitsy/scheduled-tasks.json` (`scheduledTasksFile()`), a JSON array of tasks:

| Field | Meaning |
|---|---|
| `id` | `task-<8 hex>`, unique in the file |
| `machine` | `null` for this machine, else a paired peer's id (64 lowercase hex). A peer is stored by id, not name, since names are local and can change |
| `repo` | the repo's registry name on the target machine |
| `agentType` | the type to spawn |
| `prompt` | the user's prompt, without the context header (§21.2) |
| `cron` | the schedule: a 5-field cron expression (minute hour day month weekday) or a nickname such as `@daily`, evaluated by `Bun.cron.parse` in this machine's local time zone |
| `autoRetire` | retire the spawned agent once it signals completion (§21.3) |
| `lastRunAt` | the fire time (epoch ms) of the last run claimed: the cron slot, not the moment it was claimed |
| `lastAgentId` | the id of the agent the last run started, once it started |
| `lastError` | why the last run failed to start |

A missing file is an empty list; a file that is not a valid task list is an error, never read as empty, so a later write cannot drop every task. Every read-modify-write holds an exclusive `flock` on `~/.itsybitsy/scheduled-tasks.lock` and replaces the file atomically (temp file + rename). Create and update refuse a task with no repo, type or prompt, a `machine` that is not a peer id, or a schedule `Bun.cron.parse` rejects. Update keeps the id and the last-run fields. `claimScheduledRun(id, slot)` succeeds only when the task still exists and no run at or after `slot` was claimed, and then records `lastRunAt = slot` and clears `lastAgentId` and `lastError`; it is what keeps two open dashboards from both firing one run. `recordScheduledRunResult` stores the run's agent id or error, only while `lastRunAt` is still that slot.

### 21.2 Scheduler

`src/scheduler.ts`. `ib watch` starts it once the watcher's first scan is done and the peer service has started booting (`launchDashboard`), and stops it when it quits. So a task fires only while an `ib watch` on its machine is open, and a remote task only while that peer is connected. Missed runs are not caught up.

**Tick.** Every 30 s (`SCHEDULER_TICK_MS`) a tick reads the store and, for each task, takes the latest fire time of its schedule that is after the previous tick and at or before now. For the first tick, the previous tick is 2 minutes (`SCHEDULER_GRACE_MS`) before the moment the scheduler started, and nothing due earlier fires or is logged. The first tick comes one interval (30 s) after the start, with no tick at once so peer links can reconnect before a remote run, and it fires only runs within the grace of itself. So a run that fell due in about the 90 s before the start, while `ib watch` restarted (an `ib bounce` leaves a gap of 15 to 45 s), still fires; one due 90 to 120 s before the start is a missed run. `claimScheduledRun` refuses a run the previous instance already claimed, so a restart never fires one twice, and a missed run that was already claimed (its `lastRunAt` is at or after the fire time) is not logged as skipped, since it ran. A fire time at most 2 minutes old (`SCHEDULER_GRACE_MS`) fires. An older one is a missed run (the dashboard was closed, the machine slept, the event loop stalled) and is skipped. A tick fires at most one run per task, the latest. Ticks never overlap: a tick due while another runs does nothing, and the next one covers its window. Tasks are handled one after another. A task's failure, including a store error such as a lock timeout, is logged and the tick goes on with the next task. A store file that cannot be read fires nothing and is logged once, until its error changes.

**Claim.** A due run fires with `claimScheduledRun(id, slot)`, `slot` being its fire time (§21.1). Null means another dashboard on this machine, or an earlier tick, has the run, and nothing starts. Otherwise the agent starts and `recordScheduledRunResult` stores its id, or the error when it cannot start (peer offline, repo not registered, spawn error, `maxAgents` reached). A failed run is not retried. Runs may overlap: a fire time starts a new agent even while the previous run's agent is alive. A dashboard whose last endpoint-lock attempt found another live `ib watch` on this machine holding the lock (§20.3) leaves remote tasks unclaimed: the endpoint owner has the peer links and fires them. It goes by that last lock outcome (`PeerService.endpointOwnedElsewhere`), not by the endpoint status, which reads `starting` each time the 30 s lock poll asks for the lock again; that poll and the scheduler tick fire in the same turn. A lock attempt that throws keeps the previous outcome. A dashboard that took the lock claims remote runs even when its bind then failed (a network error, say) and records why each could not start, as does one that has not asked for the lock yet.

**Prompt.** The agent's prompt is a header, a blank line, then the task's prompt (`scheduledPrompt`). The header is:

```
[Scheduled task <task id>: itsybitsy started this agent automatically at Wed 2026-11-25 09:30 (local time on <machine>), on the cron schedule "<cron>". This is a scheduled run, not a live request from the user.]
```

The time is the fire time in this machine's local time, and `<machine>` is this machine's clean name (`src/machine-name.ts`, §17.1), also for a remote task, since its schedule is read here. With auto-retire on, a second line follows:

```
When you end with 'I HAVE COMPLETED THE GOAL', this agent is retired automatically: its work is archived, not merged.
```

The sentinel is quoted, as in the stop-hook nudge. The pane-based state parsers treat an unquoted sentinel in the last 15 lines as completion, so an unquoted one in the prompt on screen could make a just-started agent read as `complete`.

**Local start** (`machine` null, `startLocalScheduledAgent`). The repo is matched by registry name, ignoring case, in the registry as read at that moment, as a remote start matches it (§20.4). A coordinator type is refused. `newAgent(repo.path, prompt, { type, autoRetire })` then runs in process, as the New Agent form calls it, with every `newAgent` check, and its stdout is the agent id. With `autoRetire` true, the agent's meta.json gets `"auto_retire": true` (§5.2); otherwise nothing is written.

**Remote start** (`machine` a peer id). `PeerService.startRemoteAgent` with `{repo, type, prompt, autoRetire}` and no attachments, which sends the JSON `new-agent` request (§20.4). The dashboard's human-caller decision applies as for the New Agent form, and a peer that is no longer paired or not connected fails the run. The start does not take the form's one-start slot (§20.5 **New Agent dialog**): it neither waits for a user's remote start in flight nor makes the form show `A remote agent start is already pending`. Quitting `ib watch` aborts it, and the run records the abort as its error.

**Log and notices.** Each fire logs `scheduler: <task id> fired its run due <time>: starting <type> in <repo> on <machine>` to `watch.log`, then `scheduler: <task id> started agent <agent id> on <machine>` or `scheduler: <task id> failed to start on <machine>: <reason>`. When a tick fires nothing for a task because every fire time since the previous tick is past the grace, it logs `scheduler: <task id> skipped its run due <time>: more than 2 min late`, with the first fire time missed since the previous tick. When the tick does fire a run within the grace, the older fire times it passed over in the same window (an hourly task after a wake at 10:01: 09:00 is passed over, 10:00 fires) are dropped without a log line, so the fire line is the only record of that window. A start shows the notice `Scheduled task started <agent id> on <machine>`, and a failure the error notice `Scheduled task <task id> failed on <machine>: <reason>`. In both, `<machine>` is this machine's name for a local task, else the peer's paired name, or its short id when it has none. A local start requests a watcher refresh, so the new row appears at once; a remote agent appears with the next poll of that peer.

### 21.3 Auto-Retire on Completion

A task with `autoRetire` on starts its agent with `auto_retire: true` in meta.json (§5.2, §21.2). Once that agent signals completion, its per-agent watchdog (§8.5) retires it. Completion means the agent's last line is `I HAVE COMPLETED THE GOAL`, after which the Stop hook writes state `complete` (§1.3.1). The retire is `ib retire <id> --force` (§1.4): the agent is archived and can be rehired, and its branch is not merged. Rehire drops `auto_retire` (§1.7.1), so a rehired agent stays up after it completes again, like any other agent. `autoRetireIfRequested` in `src/watchdog.ts` implements it.

- **Trigger**: on each watchdog tick that resolves `complete`, the watchdog reads meta.json again; it does not use the copy it read at startup. It retires the agent only when `auto_retire` is exactly `true`, `state` is still `complete`, and `state_updated_at` is at least `AUTO_RETIRE_SETTLE_SECONDS` (5 s, one poll) before now, compared in epoch seconds. A queued Codex shell wakeup for the current completion takes priority. Auto-retire checks again on a later tick while the wakeup is waiting for delivery. With `auto_retire` absent or any value other than `true`, complete handling is exactly as in §8.5.
- **Settle rule**: the Stop hook writes `complete` before it checks for uncommitted changes and, when there is no active manager, for unfinished sub-agents (§6.2). If either check fails, it queues a reminder and writes `running`. Until it does, meta.json says `complete` about an agent that is about to keep working, and a retire in that window would cut it off with uncommitted work or unmerged sub-agents. The window lasts about as long as one `git status` plus an enqueue, far less than one poll, so a `complete` that has stood for 5 s is the hook's final answer. The rule delays the retire by at most one poll.
- **Once per episode**: the watchdog runs the retire at most once per complete episode, whatever its result. An episode is one stored `complete` with its `state_updated_at`: the watchdog remembers the `state_updated_at` of the complete it tried, and a `complete` with another `state_updated_at` is a new episode and gets its own attempt. So a later completion gets its attempt even when the agent ran and completed again between two polls, and no tick saw it `running`. A new watchdog (for example after a resume, §1.6) starts with no attempt recorded. An `ib ack` (§8.5.2) does not hold back an auto-retire.
- **How it runs**: the watchdog starts `ib retire <id> --force` as a detached process (in its own session) with the agent's repo as its working directory, and waits for it. The command's output goes to a file in a new private temp directory. The teardown does not run inside the watchdog process, because the teardown itself gets the watchdog signalled. The watchdog is a tmux `run-shell` job, and a tmux server that exits with its last session (possibly this agent's) signals its jobs. While the half-torn-down agent looks stopped, `ib watch`'s cleanup of stopped agents (§1.3) also SIGTERMs `watchdog_pid`. The watchdog treats SIGTERM as a shutdown request. The detached retire process continues even if the watchdog exits first. After a successful retire, the watchdog finds the worktree gone and exits (§8.5).
- **Logging**: before the retire, the watchdog writes `[watchdog] auto-retire: state is complete and auto_retire is on — running ib retire <id> --force` to the agent's `agent.log`. A successful retire logs its own steps (`Agent retired`, …) to the same log before archiving it (§1.4), so the archived `agent.log` holds both the attempt and the result, and `watch.log` gets retire's `[retire]` line. A failure is logged to `agent.log` as `[watchdog] auto-retire failed (exit <n>) — leaving the agent as it is, no retry until it runs again: <output>`. If the command could not be started, `could not start` replaces `exit <n>`. The output is the command's stdout and stderr on one line, cut to 500 characters.
- **Failure**: a failed retire leaves the agent in whatever state the retire left it. The watchdog does not retry in that episode, and the normal complete handling of §8.5 continues, including the delayed manager or spawner fallback.
- **Machine**: the retire runs on the machine that runs the agent, because that is where its watchdog runs. A task that targets a peer works the same way: the flag is in the agent's meta.json on the peer (§21.2), and the peer's watchdog retires the agent. That peer's `ib` must include this feature.
- **Limits**: only a running per-agent watchdog retires its agent. While the watchdog is not running (§8.5 exit conditions), the agent stays as it is. `auto_retire` is not covered by the seal (SPEC-SANDBOX.md). Any process that can write the agent's meta.json can turn it on: the agent itself, or a spawner in the same repo. The result is still only a rehirable retire.

### 21.4 Scheduled Tab

`src/tui/scheduled-dialog.ts`. Scheduled is the fourth tab of the `h` setup dialog (§10.1): press `h` then `4`. The `?` help lists `h` as `setup (Hooks, Config, Peers, Scheduled)`.

**List.** Opening the tab reads `scheduled-tasks.json` and `peers.json`. It shows `Loading scheduled tasks…` until both are read, and is not refreshed while shown. Each task takes three lines, and a fourth once it has run:

- its cron, `<machine>/<repo>`, its type, and `auto-retire` when that is on. The machine is `This machine`, the peer's name from `peers.json`, or the peer's short id followed by `(unpaired)` when `peers.json` no longer lists it. When `peers.json` cannot be read, its error is shown in red above the list and a peer task shows only the short id;
- the first line of its prompt, truncated to fit;
- `next: <time>` (`nextFireTime(cron, now)`, in local time), or the `cronProblem` text in red when the schedule has no next fire time;
- once `lastRunAt` is set, `last run: <time>` followed by `started <lastAgentId>`, or by `failed: <lastError>` in red.

An empty list shows `No scheduled tasks. Press a to add one.` The list shows as many tasks as fit, keeping the selected one visible, with `↑ N more` and `↓ N more` for the rest. A task file the store cannot read shows the store's error in red, and `a`, Enter and `x` do nothing.

**Keys.** j/k and ↑/↓ move the selection. `a` opens the form for a new task, Enter opens it for the selected task, and `x` asks `Delete the scheduled task "<cron>" on <machine>/<repo>?` with Cancel focused. Delete removes the task and reopens the tab with the next task selected (the previous one when it was the last). Cancel or Esc reopens the tab with the task still selected. Esc on the tab closes setup. The tab has no text field, so `1` to `4`, Tab and Shift+Tab always switch tabs.

**Form.** `New Scheduled Task` or `Edit Scheduled Task`, with these fields in Tab order (Shift+Tab goes back):

| Field | Behavior |
|---|---|
| Machine | `This machine`, then every peer in `peers.json` in file order, connected or not, each labeled with its name and link status (§20.4). |
| Repo | For this machine, its registered repos' registry names. For a peer, the registry names its link reports while connected; an offline or connecting peer offers none. |
| Type | The spawnable types without `repo-coordinator` and `system-coordinator`. Until the user picks one, a new task's Type is the selected repo's default, chosen as the New Agent form chooses it (`resolveDefaultAgentType`): the `defaultAgentType` of this machine's repo with that registry name (ignoring case, also for a peer's repo) when it is offered, else `manager`, else the first type. |
| Schedule | A single-line cron input. Under it, the dim hint `min hour day month weekday, e.g. 30 9 * * 1-5`, then `next: <local time>` or the `cronProblem` text in red, recomputed on every keystroke. |
| Auto-retire | A checkbox, toggled with Space or Enter, with the dim note `retire the agent when it signals I HAVE COMPLETED THE GOAL (archived, not merged)` (§21.3). Off for a new task. |
| Prompt | Multi-line, the New Agent form's prompt editor. |
| `[ Cancel ]  [ Save ]` | Enter activates the focused button; ← and → move between them. |

Machine, Repo and Type cycle as the New Agent form's Machine and Type do: Space, Enter or → for the next choice, Shift+Space or ← for the previous. A change of machine keeps the picked repo when the new machine offers a repo of the same name (ignoring case), and otherwise shows its first repo. Peer link changes redraw the form. When the chosen machine offers no repo, the Repo field shows `(none)` and a red line says why (`No repos are registered on this machine.`, `<peer> is <status>: its repos are known only while it is connected.`, `<peer> reports no repos.` or `<peer> is no longer paired.`). Save is then disabled, and Tab skips it. Every typed character, digits and letters included, goes into the focused Schedule or Prompt field; on a button, a typed character moves focus to Prompt and is typed there.

When editing, the task's machine, repo and type stay choices even when the machine is no longer paired (shown as `<short id> (unpaired)`), the repo is not reported now, or the type is no longer spawnable, so editing one field never retargets the task.

Save trims the prompt and calls `createScheduledTask` or `updateScheduledTask` (§21.1). The form ignores keys until the write settles. A refused or failed Save shows the error in red under the buttons and keeps the draft. The error stays until a key edits a field or moves focus, as typing clears the Peers tab's error. A successful Save reopens setup on the Scheduled tab, with the list read again and the saved task selected. Esc or Cancel reopens the tab without saving, with the previously selected task selected.
