# SPEC: Codex CLI as an alternative agent model

Status: **DRAFT — design.** Phase 0 + Phase 1 + Phase 2 spike + Phase 3 + Phase 4 + Phase 6 + Phase 7 + Phase 8 all IMPLEMENTED, reviewed, and merged on `agent/codex-agent` (3657 tests pass + tsc clean). Phase 5 is partially implemented: retry-exhaustion and model-capacity API errors are detected (§5.6); compaction and other API-error patterns remain deferred. Phase 2 is docs-only (3 commits, +534 lines on `CODEX-CLI-NOTES.md`) and resolved THE CRUX (D4 silent-deny confirmed) plus the inline-`-c` registration architecture. Phase 3 = hook handlers + dispatcher (5 commits merged). Phase 4 = spawn-path branching in `newAgent()` + AGENTS.md generation + `ib write-pid` + dispatcher dry-run exercising the real handler + claude byte-snapshot regression guard (8 commits merged including review fix-ups). Phase 6 = watchdog gating behind `classifyAgentCli` helper (2 commits merged: `bd9bb9b` + `ae31787`). Phase 7 = `resumeAgent()` codex branch + `buildCodexResumeContent` + resume-time dispatcher precheck + claude resume.sh byte-snapshot regression guard (5 commits merged: `f2c10ae`, `86077a0`, `5e3b903`, `0cd1d02`, `8c5a395`). Phase 8 = SPEC.md §18 + CLAUDE.md implementation notes (3 commits merged: `9da9d6b`, `88e3ede`, `eb65760`). Remaining Phase 5 work: compaction and other API-error patterns, pending captured evidence.
Branch: `agent/codex-agent`. Author: codex-agent (manager). Last updated: 2026-05-31 (Phase 8 docs fold-in merged; held before Phase 5 per system coordinator; Phase 5 remains LAST — hook-driven state writes already landed in Phase 3, but the override-state UI-scraping parser needs empirical codex UI strings best gathered after the manual end-to-end gate run).
Companion docs (supporting evidence, do not duplicate here):
- `SETTINGS-HOOKS-RESEARCH.md` — authoritative Claude vs Codex settings/hooks reference (every claim evidence-tagged).
- `MODEL-NAME-FORMAT-PROPOSAL.md` — design proposal that drove the §5.1 + Phase 1 design.
- `CODEX-CLI-NOTES.md` — raw research notes + binary facts.

**Current path-policy addendum (Phase B, 2026-09-05):** The original Codex
design below predates the shared filesystem policy. Codex and Codex-backed fugu now use the same
deny-by-default top-level `paths:` model as Claude: `meta.paths` plus
CLI-appropriate runtime roots feed `resolvePreparedAccess()`. A missing block
defaults all three member lists to empty; in a partial object, only omitted
members default empty and populated entries remain enforced. The retired `allowedPaths` field is not
accepted. The Bash scanner is advisory; the Seatbelt profile is the kernel
boundary when enabled. The codex SessionStart hook builds the role
instructions (see the instructions addendum below) from the agent's current
frozen metadata, so after resume or `ib sandbox refresh` the displayed policy
matches enforcement. [SPEC.md §6.1](SPEC.md) and
[SPEC-PATH-ALLOWLIST.md](SPEC-PATH-ALLOWLIST.md) are authoritative for this
cross-CLI policy.

**Current sandbox/approval addendum (2026-09-08, disabled mode revised
2026-10-28):** Codex and Codex-backed Fugu always launch with `-a never`, at
spawn and resume, so hooks decide every tool allow/deny without a native user
prompt. With the itsybitsy kernel sandbox enabled they use
`-s danger-full-access` inside the shared `sandbox-exec` and proxy wrapper.
With it disabled they omit the itsybitsy wrapper, proxy, and denial collector,
and keep Codex's own sandbox through the `itsybitsy_agent` native permission
profile described in the next addendum (no `-s`). Inline hooks and
`--dangerously-bypass-hook-trust` remain in both modes. Any older literal launch
line or phase ledger below that says `-a`/`-s` are omitted in disabled mode,
that presents one fixed sandbox mode for every launch, or that says disabled
mode uses `-s workspace-write`, is superseded by these addenda. Codex's native
sandbox still routes `ib new-agent` through the watchdog. The spawn broker
accepts explicit `meta.sandbox.enabled: false` with a genuinely absent seal; it
always checks for a seal first and rejects existing seal mismatches, corruption
and read failures. Normal caller spawn-permission checks remain in force
(SPEC-SANDBOX §4C.6).

**Current permission-profile addendum (2026-10-28):** with the itsybitsy kernel
sandbox disabled, `git add`/`git commit` failed under `-s workspace-write`.
Codex keeps the resolved `gitdir:` target of the worktree's `.git` pointer
read-only, and on macOS also carves it out of the broader `--add-dir <commonDir>`
root. That per-worktree Git admin dir holds `index.lock`, `logs/HEAD` and
`COMMIT_EDITMSG`. Disabled spawn and resume (Codex and Fugu share the builders
in `src/codex-spawn.ts`) therefore launch with no `-s`, and with these inline
flags in place of the old `-c sandbox_workspace_write.network_access=true`:

```
-c 'default_permissions="itsybitsy_agent"'
-c 'permissions.itsybitsy_agent.extends=":workspace"'
-c 'permissions.itsybitsy_agent.network.enabled=true'
-c 'permissions.itsybitsy_agent.filesystem={"<gitDir>"="write","<commonDir>/objects"="write","<commonDir>/refs"="write","<commonDir>/logs"="write"}'
```

- `<gitDir>` comes from `git rev-parse --git-dir` and `<commonDir>` from
  `git rev-parse --git-common-dir`. Both run in the worktree, and the results
  are canonicalized (realpath). The admin dir's name is Git's own
  (e.g. `.git/worktrees/repo4`) and is never derived from the agent id. Codex
  lifts its gitdir protection only for an entry with that exact path. Spawn and
  resume share one resolver (`resolveCodexGitRoots` in `src/ib-commands.ts`).
  A `--git-dir` failure refuses the launch.
- `:workspace` writes the cwd, every `--add-dir` root and the temp dirs, keeps
  `.git`/`.codex`/`.agents`/`.aws` under each root read-only, and has no
  network. `network.enabled=true` restores the unrestricted network the legacy
  key gave.
- The `--add-dir` grants are unchanged: coordinator home, `~/Library/Caches`,
  `<commonDir>`, and the parent repo's `.itsybitsy`/`.claude`. The existing
  `--add-dir <commonDir>` still grants the whole common dir (including
  `hooks/` and `config`); the profile does not narrow it. The
  `objects`/`refs`/`logs` entries are redundant with it and only make the
  profile name every Git dir add/commit write. Only the `<gitDir>` entry is new
  access.
- No `-s` and no `sandbox_workspace_write.*` in disabled mode. Any `-s` makes
  Codex use its legacy settings and ignore `default_permissions`, and Codex
  rejects both overrides together. `sandbox_workspace_write.*` is ignored once
  a profile is selected.
- Codex splits a `-c` key on every `.`, so the paths sit inside ONE TOML
  inline-table value, never in a key. Each path must be absolute and contain no
  quote, backslash or control character.
- No fallback: a disabled builder without the Git dirs throws. It never falls
  back to `-s workspace-write` or `danger-full-access`. No Codex config file is
  written: not `~/.codex/config.toml` and not a project `.codex/config.toml`.
- Enabled mode is unchanged: `-s danger-full-access` inside our wrapper, the
  legacy `sandbox_workspace_write.network_access=true` key, and no profile.
- Resume re-passes the identical flags. From the codex rust-v0.165.0 source:
  - The app-server restores a session's saved permissions (its saved profile
    id, or its saved legacy policy) only when the resume request carries no
    permission override.
  - The TUI sends the command-line `default_permissions`, `permissions` and
    `network` keys with the resume request, and that counts as an override.
  - So resume uses `itsybitsy_agent` whether the session began under it or
    under the pre-change `-s workspace-write`. A legacy session saved no
    profile id.
  - Only an explicit remote app-server endpoint drops these keys, and ib
    never uses one.
- Residual risk: a writable admin dir lets an agent rewrite
  `<gitDir>/commondir`, though the common dir was already writable. The
  `<gitDir>` entry only works if it matches, byte for byte, the path Codex
  resolves from the worktree's `.git` pointer. Git writes the realpath into
  that pointer, and ib realpaths `git rev-parse --git-dir`, so they should
  match; live checks have not confirmed this.
- Status: verified against the codex 0.165.0 source and covered by unit and
  integration tests. **Live checks have NOT passed yet.** Still to run: disabled
  spawn then `git commit`; a write outside the roots is denied; resume of a
  post-change session and of a pre-change session, then `git commit`.

**Disabled-mode path forwarding (2026-10-30):** Codex and Codex-backed Fugu merge translated `paths.allowRead`, `paths.allowWrite`, and `paths.deny` into that same single filesystem map. Spawn translates `resolvedPathsConfig`; resume translates frozen `meta.paths`, never current type files. `ib sandbox refresh` remains the explicit way to replace frozen policy. Exact and plain trailing `/**` allow entries become direct roots; other allow globs expand to existing authorized matches at each launch/resume. No enclosing directory is granted to approximate a glob. New matches require the next launch/resume. The syntax is unchanged; forms that cannot be represented safely fail closed rather than widening access.

Read grants stay read-only; write grants permit read and write. Equal-path writes win over reads, narrower reads remain restrictions, and denies take precedence, including over the explicit Git grants. Duplicate keys are merged deterministically before rendering. Existing `--add-dir` roots and inherited `:workspace` protections remain; broader authored reads do not override deeper inherited runtime writes. The native baseline is still broader than the hook policy, so this is not whole-policy equivalence: hooks continue to enforce frozen paths and tool permissions. Enabled kernel mode never translates these native grants and retains its existing wrapper, hooks, approval and network configuration. Inline paths must remain absolute and quote-safe. Live sandbox enforcement has not been verified for this forwarding change.

**Delivered attachments with the outer kernel sandbox off.** The hook enforces read-only access to delivered attachment directories for agent tools. Child processes can still modify those files. The pinned Codex profile cannot express a write-only deny glob. The itsybitsy Seatbelt profile enforces read-only access for child processes when enabled.

**Translation limits:** unbounded basename-anywhere allow globs (such as `**/name`) are rejected unless redundant. Snapshot read globs that would override a lower-priority live write subtree are rejected: expansion cannot keep future matches read-only. Overlapping file-only snapshots resolve using the shared path precedence. Snapshot scans skip symlinks and fail on scan errors or a frozen scan prefix whose canonical location changed. Exact output keys containing literal glob metacharacters and deny patterns whose semantics cannot be preserved are rejected. Deny globs containing `?` are rejected because native byte matching differs from the shared UTF-16 matcher on Unicode filenames; `?` in allow-glob snapshots remains supported. Other safely representable deny globs stay patterns, so future denied matches stay denied. Existing inline-TOML conventions reject quotes, backslashes and control characters in output paths; spawn cleans up on rendering failure, while resume refuses without replacing the existing script. These restrictions apply only to native forwarding with the itsybitsy kernel sandbox disabled.

**Ordinary agent worktree restriction:** Codex and Fugu worktree agents need the
checkout for their `.codex/` gitignore entry, dispatcher prechecks, and launch
setup. Ordinary agent creation rejects `--no-worktree`. The repo coordinator
has its own shared-checkout launch for Codex and LM Studio.

**Codex coordinator hook admission.** Both coordinator roles register the
generated handlers in the session-flags layer. Each launch enables and trusts
the exact declaration under its synthetic `/<session-flags>/config.toml`
handler key. Codex applies user and session-flags state per handler, with the
session-flags values taking precedence.[^1] Hook discovery loads declarations from
each eligible layer independently, including trusted project `.codex` files,
the user config and `hooks.json`, managed sources, and enabled plugins. Global
trust bypass admits unrelated enabled handlers and still respects saved
`enabled=false`. Managed-only requirements exclude session-flags hooks, and
managed or built-in handlers ignore ordinary per-hook enablement.[^2]

Coordinators disable plugin discovery and the inherited `notify` command in
their session flags, scope project trust to their working directory, and run
with `--no-daemon` so resume uses this launch's configuration.[^3] A bounded local
app-server probe reads requirements, effective configuration and `hooks/list`
before launch. It starts no thread or turn. Both coordinator roles require
the exact generated `PreToolUse`, `SessionStart`, `UserPromptSubmit`, and
`Stop` hooks, all synchronous. System coordinators also register `Interrupt`
with the same dispatcher as `Stop`. The Telegram bridge uses the recorded
turn state for typing updates (SPEC.md §4.7). Admission refuses
unexpected enabled hooks, disabled hooks that would trigger Codex's
startup trust review, incompatible managed requirements, and incomplete
inventories.[^4] The app-server filters out built-in plugin handlers
from the inventory, so plugin discovery must be disabled.[^5] Both processes use
the same `HOME` and `CODEX_HOME`; no trust settings are written to the user's
configuration. Explicit `codex:` launches select the built-in OpenAI provider
and official auth-dependent endpoint on start and resume.[^6][^7] LM Studio keeps its
loopback provider. The coordinator still uses the environment's network proxy
policy.

The system coordinator starts in its coordinator home with the installed `ib`
directory on `PATH`. Both coordinator hooks validate the tool input and return
approved shell commands unchanged, apart from repo coordinator Git commands,
which get flags to keep inspection read-only. A custom Codex shell environment
must keep `ib` on its effective `PATH`. The hooks check the directory Codex
reports. Codex 0.165 can execute a command in a different working directory
from the one it reports to the hook.[^9] Codex 0.175 reports the local command's
resolved working directory.[^10]

Admission checks the configuration available at launch. Codex independently
loads configuration for the interactive session, so changes to local or
managed inputs can occur between those loads. The shell guard converts a
dispatcher failure that returns to the shell into a blocking exit code.
Codex can still proceed if its own hook runner times out or cannot execute the
hook.[^8] A fail-closed runtime guarantee requires an authorization check at
Codex's tool dispatch boundary, before shell, native, or MCP tool side effects.

[^1]: [Codex 0.165.0, `hook_states_from_stack`](https://github.com/openai/codex/blob/rust-v0.165.0/codex-rs/hooks/src/config_rules.rs)
[^2]: [Codex 0.165.0, `discover_handlers` and `hook_enabled`](https://github.com/openai/codex/blob/rust-v0.165.0/codex-rs/hooks/src/engine/discovery.rs)
[^3]: [Codex 0.165.0, CLI app-server target selection](https://github.com/openai/codex/blob/rust-v0.165.0/codex-rs/cli/src/main.rs)
[^4]: [Codex 0.165.0, `review_is_needed` and its disabled-hook test](https://github.com/openai/codex/blob/rust-v0.165.0/codex-rs/tui/src/startup_hooks_review.rs)
[^5]: [Codex 0.165.0, `hooks_list_response` and `hooks_to_info`](https://github.com/openai/codex/blob/rust-v0.165.0/codex-rs/app-server/src/request_processors/catalog_processor.rs)
[^6]: [Codex 0.165.0, configuration and model provider selection](https://github.com/openai/codex/blob/rust-v0.165.0/codex-rs/core/src/config/mod.rs)
[^7]: [Codex 0.165.0, `ModelProviderInfo::to_api_provider` official URL defaults](https://github.com/openai/codex/blob/rust-v0.165.0/codex-rs/model-provider-info/src/lib.rs)
[^8]: [Codex 0.165.0, PreToolUse `parse_completed`](https://github.com/openai/codex/blob/rust-v0.165.0/codex-rs/hooks/src/events/pre_tool_use.rs)
[^9]: [Codex 0.165.0, directory reported by `run_pre_tool_use_hooks`](https://github.com/openai/codex/blob/rust-v0.165.0/codex-rs/core/src/hook_runtime.rs#L193-L206)
[^10]: [Codex 0.175.0, `ExecCommandHandler::pre_tool_use_cwd`](https://github.com/openai/codex/blob/rust-v0.175.0/codex-rs/core/src/tools/handlers/unified_exec/exec_command.rs#L419-L435)

**Current instructions addendum (2026-09-23, revised 2026-09-24):** itsybitsy
no longer writes a per-agent `<worktree>/AGENTS.md` and no longer copies any
`CLAUDE.md`. Codex reads one `AGENTS.md` per directory, so the generated file
clobbered a repo-tracked `AGENTS.md`. Instead:
- **Role instructions** (session-start template, wrapper stripped, plus the
  skills catalogue — `buildAgentRoleBody()`) come from the codex SessionStart
  hook (`ib hooks codex-session-start`) as
  `hookSpecificOutput.additionalContext`, the same way Claude gets them.
  Nothing travels on the command line. Codex 0.154.0 runs SessionStart on
  startup, resume, `/clear` and after every compaction (`source` =
  `startup`/`resume`/`clear`/`compact`; our matcher is `.*`), and records the
  text as a developer message before that turn's user input — so the agent
  has it before its first turn, and again after each compaction (compaction
  drops the old copy). Codex cuts `additionalContext` above 2,500 estimated
  tokens (bytes ÷ 4) down to a preview plus a file path; the role text is
  larger, so the hook registration sets `additionalContextLimit=0` to turn
  that off. Hook stdout has no size cap.
- **Project instructions** come from the repo's own `AGENTS.md`, read natively.
  The old `@./CLAUDE.md` line was never expanded (codex has no `@` import).
- **User-wide instructions** come only from codex's global `~/.codex/AGENTS.md`
  (the old inline of `~/.claude/CLAUDE.md` is gone). A symlink
  `~/.codex/AGENTS.md -> ~/.claude/CLAUDE.md` shares one file with Claude; the
  `_all.md` read floor on `~/.codex` and `~/.claude` keeps both readable under
  the kernel sandbox.
- **Resume:** the hook runs with `source: "resume"` and adds the role text
  built from the current frozen meta (so `ib sandbox refresh` changes are
  included) before the first resumed turn. Copies from earlier in the session
  stay in the resumed history until the next compaction drops them.
- **Agents spawned before this change:** no migration code. Retire them and
  start fresh agents with `ib new-agent`; do not resume or rehire them.
Any older text below that says itsybitsy writes, regenerates, or relies on a
worktree `AGENTS.md`, or inlines a `CLAUDE.md`, is superseded by this addendum.
[SPEC.md §18.6–18.7](SPEC.md) carries the summary.

> This SPEC governs adding OpenAI's **Codex CLI** (`codex`, v0.135.0) as a per-agent
> alternative to the `claude` CLI. It MUST be read alongside the project `SPEC.md`
> and the Cross-Cutting Review Checklist in `AGENTS.md` (agent functionality, hooks,
> watchdog, `ib watch`). Every phase ends in a verifiable acceptance gate
> (`bun test` + `bunx tsc --noEmit` green).
>
> **Process rule:** any exploratory agent that surfaces a load-bearing finding
> triggers a SPEC update before the next implementation phase starts. Supporting
> docs (research, proposals, notes) are evidence-only; this SPEC is the single
> design source of truth.

---

## 1. Summary & goal

A user selects an agent's CLI/provider explicitly via a **`<cli>:<model>`** model string
(e.g. `claude:opus`, `claude:claude-opus-4-7`, `codex:gpt-5.1-codex`,
`codex:o3-mini`, `fugu:fugu`, `fugu:fugu-ultra`). itsybitsy parses the prefix to choose the underlying CLI —
**no inference**, no hidden model→CLI guessing table. A codex agent launches the
**interactive `codex` TUI inside tmux** — exactly the way `claude` agents are
launched today — instead of `claude`. The agent's permissions are enforced by a
**generated PreToolUse hook script** translating the existing agent-type `.md`
permission lists, configured **deny-by-default** so the agent **never shows an
approval prompt** and runs unattended in tmux.

Non-goals (this SPEC): no headless/`codex exec` agent loop; no new dashboard
panes; no multi-provider abstraction beyond claude|codex; no change to Claude
agents' core launch behavior (other than the `<cli>:<model>` parse).

---

## 2. Authoritative decisions (from the user)

| # | Decision | Status |
|---|---|---|
| D1 | **`<cli>:<model>`** selects the CLI and provider by prefix. `claude:` launches Claude, `agy:` launches Antigravity, and `codex:`, `fugu:`, and `lmstudio:` launch Codex. Bare names are invalid. Codex receives the exact model ID for the selected provider. | Updated (2026-12-07). |
| D2 | Codex agents launch **headed/interactive in tmux**, like Claude — NOT `codex exec`. Preserves `C` (open-in-Ghostty → live interactive session). | Unchanged. |
| D3 | **Reuse the same agent-type permission lists** (`_all.md` / `_non_coordinator.md` / `<type>.md`). Translate `allow`/`deny` into a generated PreToolUse hook script on the codex side (no `permissions.allow/deny` array equivalent in codex). | Refined (was "translate to Codex hook rules"; the research confirmed the only path is a generated script). |
| D4 | **Auto-deny anything not granted by a hook; never prompt.** Codex runs unattended in tmux and must never surface an approval modal. | Unchanged. |
| D5 | **No backwards compatibility, no migration.** Existing meta.json / config files with bare names are invalid under the new format; user (sole user) fixes them by hand. | NEW (2026-05-30). |
| D6 | **Unknown CLI = hard-reject at spawn** with a clear message ("Unknown CLI '<X>' in model '<X>:<model>'; known: claude, codex"). No silent fallback. | NEW (2026-05-30). |
| D7 | Scope = SPEC + phased implementation, verified incrementally. Phase 0 already merged. | Updated. |
| D8 | **Display the canonical `<cli>:<model>` form everywhere.** Dashboard info-panel, agent-tree column, anywhere the model is shown. Under D1/D5 all stored values are already qualified — UI just renders them verbatim. | NEW (2026-05-30). |
| D9 | **Every agent-type's `.md` frontmatter may set `model:`** (qualified `<cli>:<model>` form). Applies to all types: `system-coordinator.md` (system coordinator), `repo-coordinator.md` (per-repo coordinator), `manager.md`, `worker.md`, plus any user-defined types. Coordinators are NOT claude-only — they can be set to a codex model via their agent-type frontmatter. | NEW (2026-05-30). |

---

## 3. Confirmed Codex capability mapping (v0.135.0)

Authoritative reference: `SETTINGS-HOOKS-RESEARCH.md` (every claim evidence-tagged). Load-bearing facts that drive this SPEC:

### 3.1 What works as we hoped
- **Sub-models:** `codex -m <MODEL>` selects the model. `-m` is **free-form / server-validated** — codex does NOT enumerate model names at the CLI. [research §B5]
- **Interactive launch:** bare `codex [OPTIONS] [PROMPT]` runs the interactive TUI; positional prompt seeds the session, like `claude "<prompt>"`. [research §B5]
- **Hook events match Claude:** `PreToolUse`, `PostToolUse`, `SessionStart`, `UserPromptSubmit`, `Stop`, `PermissionRequest`, `SubagentStart`, `SubagentStop`. [research §B2/B3]
- **PreToolUse JSON contract ≈ Claude:** identical `hookSpecificOutput.{permissionDecision, permissionDecisionReason}` shape; one field renamed (`modifiedToolInput` → `updatedInput`); exit code 2 = block on both. [research §B3, §C]
- **Never-prompt VERIFIED (Phase 2 spike Q1):** `-a never` + a PreToolUse hook returning `permissionDecision: "deny"` blocks **silently in interactive tmux** — no modal, no approval UI. TUI shows a one-line `• PreToolUse hook (blocked)` entry with the reason; model receives the deny as tool-output and continues autonomously. D4 confirmed end-to-end.
- **Hook registration uses inline `-c` flags (Phase 2 spike Q2).** ItsyBitsy passes `-c 'hooks.PreToolUse=[{...}]'` directly to the CLI, so registration works without a per-worktree config or a pre-existing project trust entry. Codex can still request folder trust at startup (§5.7). ItsyBitsy uses the launching account's Codex home for authentication (§3.2).
- **Native session-start instructions:** Codex reads `AGENTS.md` in the worktree natively. [research §C] That is the REPO's own file; itsybitsy's role instructions come from the SessionStart hook's `additionalContext` (instructions addendum at the top). Codex reads at most one file per directory (`AGENTS.override.md` wins over `AGENTS.md`) and does not expand `@path` imports (confirmed in the 0.154.0 source, `codex-rs/core/src/agents_md.rs`).
- **PreToolUse fires for `apply_patch` on v0.135.0 (Phase 2 follow-up).** Earlier docs (openai/codex#16732) suggested apply_patch was exempt; empirical verification shows the hook fires with the full patch body in `tool_input.command` (containing `*** Add File:` / `*** Update File:` / `*** Delete File:` directives with target paths). itsybitsy can gate file edits via the same hook handler that gates Bash — see §5.5. **Hook is the primary boundary, not the sandbox.**

### 3.2 Real gaps we must work around
- ~~**`apply_patch` does NOT fire PreToolUse hooks** (open issue openai/codex#16732).~~ **RESOLVED (Phase 2 follow-up):** apply_patch DOES fire PreToolUse on v0.135.0 with the full patch body (including target paths) in `tool_input.command`. The hook is the primary boundary for both Bash AND file edits. See §5.5 for the unified path-extraction approach.
- **`-s workspace-write` allows writes to `/tmp`, `$TMPDIR`, and `~/.codex/memories` by default (Phase 2 follow-up).** Codex's default `writable_roots` on macOS includes `/private/tmp` (= `/tmp`), `/private/var/folders/.../T`, and `~/.codex/memories` in addition to cwd. The sandbox alone does NOT keep a codex agent inside its worktree — writes to these paths succeed without firing the hook. **Hook is the enforcement layer; sandbox is defense-in-depth.** Writes to non-writable roots like `~/Documents` or `../../parent` are MODEL-level declines (codex's system prompt lists writable_roots) — an adversarial prompt could bypass model self-restriction, so the hook must still gate.
- **No `permissions.allow/deny` array equivalent** in codex; no `--allowedTools`/`--disallowedTools` CLI flags. [research §C "Where there is NO clean equivalent"] ⇒ We MUST translate the agent-type allow/deny lists into a **generated PreToolUse hook handler** invoked per tool call. The handler is implemented as a TypeScript dispatcher (`ib hooks codex-pre-tool-use <agentId>`) — same architecture as the existing claude hooks. No on-disk shell script is needed.
- **`Task` interception is irrelevant** — codex has no `Task` tool. The equivalent is the `SubagentStart` event (documented but not yet battle-tested per issues #14754/#18888). [research §C] ⇒ `intercept-task` is a no-op on codex; gate sub-agent spawning via `SubagentStart` if/when needed.
- **No system-prompt CLI flag** (no `--append-system-prompt`). [research §C] ~~⇒ Use the worktree `AGENTS.md` instead.~~ **Superseded (2026-09-24):** the SessionStart hook's `hookSpecificOutput.additionalContext` adds the role text as a developer message next to the repo's `AGENTS.md`, the same mechanism Claude uses (see the instructions addendum at the top).
- **`-a never` is "never PROMPT", not "deny everything by default."** Without our PreToolUse hook a command would be ALLOWED (subject to sandbox); with the hook returning deny-by-default, denied commands return to the model rather than escalating to a human. The hook is what makes D4 true.
- **Hash-pinned hook trust.** Codex hashes the normalized declaration and skips an untrusted handler. Ordinary worktree launches use `--dangerously-bypass-hook-trust`. Coordinator launches use the scoped handler trust and inventory check described above.
- **No hot-reload.** Codex config + hooks require a fresh session to pick up edits (Claude reloads `permissions`/`hooks` live). [research §C] ⇒ Mutations require respawn.
- **Permission model is 2D.** Codex: `-a {untrusted|on-request|never} × -s {read-only|workspace-write|danger-full-access}`. Claude: 1D `--permission-mode`. [research §C] The original pre-kernel mapping was `-a never -s workspace-write`. The current contract keeps `-a never` in both modes, uses `-s danger-full-access` only inside our wrapper, and replaces `-s workspace-write` with the `itsybitsy_agent` permission profile (`:workspace` plus the Git admin dir) when the itsybitsy kernel is disabled.
- **No `.local`-style override file and no on-disk per-worktree config is used.** Hooks are registered via inline `-c` at launch time (Phase 2 spike Q2); no per-worktree config.toml is written by itsybitsy. `<worktree>/.codex/hooks/` is added to `.gitignore` to cover any incidental files (e.g. hook logs).
- **`CODEX_HOME` relocation breaks auth (Phase 2 spike B2).** Setting `CODEX_HOME=<per-agent-path>` triggers the first-time-login flow because `~/.codex/auth.json` isn't in the redirected home. **NOT pursued** (per user direction — no symlink workaround either). itsybitsy uses global `~/.codex/` for auth + sessions + memories; per-agent isolation comes from cwd + inline `-c` hooks + the worktree path-isolation matcher in the hook handler.
- **Hook failure mode is FAIL-OPEN (Phase 2 spike B1).** Per the codex docs at `developers.openai.com/codex/hooks`: a hook that crashes, emits malformed JSON, or returns an unsupported `permissionDecision` is marked failed and the tool call PROCEEDS. The hook handler MUST wrap all logic in try/catch and emit a deny payload on exception. See §5.5 for the defense-in-depth requirements.
- **`permissionDecision: "allow"` requires being paired with `updatedInput` (Phase 2 spike B1).** Standalone `permissionDecision: "allow"` triggers `error: PreToolUse hook returned unsupported permissionDecision:allow` and fails open. Explicit allow must echo the original `tool_input` back as `updatedInput` (a no-op rewrite). Alternative is to emit `{}` and rely on "no decision = proceed" (works empirically but undocumented).
- **PreToolUse is not airtight** (OpenAI's own caveat — model may route around a blocked tool via another path). [research §B3] ⇒ Hooks + sandbox layered together is the defense; either alone is insufficient.

### 3.3 Canonical codex launch line (Phase 2 shape, current mode split)

```
codex -m <MODEL> -a never -s <SANDBOX_MODE> \
      --dangerously-bypass-hook-trust \
      -c 'hooks.PreToolUse=[{matcher=".*",hooks=[{type="command",command="<abs ib> hooks codex-pre-tool-use <agentId>",timeout=30}]}]' \
      -c 'hooks.SessionStart=[{matcher=".*",hooks=[{type="command",command="<abs ib> hooks codex-session-start <agentId>",timeout=30,additionalContextLimit=0}]}]' \
      -c 'hooks.UserPromptSubmit=[{matcher=".*",hooks=[{type="command",command="<abs ib> hooks codex-user-prompt-submit <agentId>",timeout=30}]}]' \
      -c 'hooks.Stop=[{matcher=".*",hooks=[{type="command",command="<abs ib> hooks codex-stop <agentId>",timeout=30}]}]' \
      "<prompt>"
```

Where `<MODEL>` is the **model half** of the parsed `<cli>:<model>` (the `codex:` prefix is stripped), `<abs ib>` is the absolute path to the `ib` binary resolved at spawn time (NOT a bare `ib` — codex's spawn environment may have a different PATH; see §5.5), and `<agentId>` is the itsybitsy agent id (ASCII, regex-validated, safe to interpolate).

`-s <SANDBOX_MODE>` is `-s danger-full-access`, and it appears only when this
entire command runs inside the enabled itsybitsy `sandbox-exec` wrapper. When
the itsybitsy kernel sandbox is disabled there is no `-s`; the launch carries
the `itsybitsy_agent` permission-profile `-c` flags instead (see the
permission-profile addendum at the top). `-a never` and the generated hooks are
invariant across both modes.

**Hook registration uses launch arguments.** Inline `-c` flags register hooks without writing a project or user config file. Codex itself persists folder trust when the watchdog accepts the startup menu (§5.7).

`-C <worktree>` is OPTIONAL — codex inherits cwd from the parent shell (tmux is already created in the worktree by itsybitsy). Add it only as defensive belt-and-braces if a future codex version changes cwd resolution.

`--dangerously-bypass-hook-trust` is **mandatory on every invocation** because the inline hook command's hash changes every spawn (the `<agentId>` interpolates into it). User has explicitly accepted this bypass — see Authoritative Decision D4.

**Path-safety precondition (per reviewer #2 #3):** the `<abs ib>` path is interpolated into a TOML string literal inside a shell single-quoted argument. Before constructing the `-c` payload, itsybitsy MUST validate that the resolved binary path contains no `'`, `"`, `\`, or control characters. If it does, fail the spawn with a clear error pointing the user at the unsafe install path. (itsybitsy's default install paths are safe; this guards against user-customized installs.)

**Model availability:** Codex model availability is account/server-defined and changes faster than ib releases. itsybitsy validates only the `<cli>:<model>` selector syntax, passes the model half through to the Codex CLI, and lets Codex report unsupported models. `ib list-models` is a discovery list of common selectors, not a spawn-time allow-list.

---

## 4. itsybitsy seams (verified file anchors)

| Seam | Location | Notes |
|------|----------|-------|
| AgentMeta type | `src/agents.ts:49` | `model: string` at :60; `session_id` at :51; **`codex_session_id?: string`** added in Phase 0 for codex resume. No `cli` field (parsed on demand per D1). |
| Model default | `src/config.ts:24` (`model` default `"claude:opus"`); coordinator `:32` (also `"claude:opus"`) | ✅ DONE in Phase 1 — defaults updated from bare `"opus"` to qualified form (D5: no back-compat). |
| Model precedence | `src/ib-commands.ts` newAgent (`--model > <type>.md model > _non_coordinator.md model > _all.md model > config.model > 'claude:opus'`); main's `0791dd6` layered walk preserved through rebase | ✅ DONE in Phase 1 — default literal is `"claude:opus"`; main's layered walk + parseModel validation integrated. |
| isValidModel | `src/validation.ts:14` allowlist `^[a-zA-Z0-9._:-]+$` | ✅ DONE in Phase 1 — widened to allow `:` (the one load-bearing one-character change; without it every qualified model would be rejected at spawn). |
| VALID_MODELS allowlists | `src/config-command.ts:6` (`["sonnet","opus","haiku"]`), `src/hooks/intercept-task.ts:24` (same set + `""`) | Replace with `parseModel + KNOWN_CLIS` validation (must accept any `<known-cli>:<model>`). |
| session UUID | `src/ib-commands.ts:2723` `crypto.randomUUID()`; stored `:2781` `session_id` | Codex has its own rollout-id model; capture into `codex_session_id` after first launch. |
| Spawn `claude` cmd | `src/ib-commands.ts` `newAgent()` — `claudeArgs` built `2989–3010`; generated `start.sh` written from `:3072`; launch lines **`3111`/`3113`** (`setsid claude --session-id … "$(cat promptfile)"` / bare `claude --session-id …`); `CLAUDE_PID=$!` at `:3115`; SIGHUP `trap '' HUP` at `:3091` | **Branch point for codex launch.** Pass `parseModel(model).model` (NOT the raw `<cli>:<model>`) to `--model`. |
| Resume `claude` cmd | `src/ib-commands.ts` `resumeAgent()` — args ~587–590, `resume.sh` written 619–709, `claude --resume …` launch lines ~663/665, SIGHUP-ignore insulation 635–644 | Codex resume differs: `codex resume <id>` via `codex_session_id` (not `claude --resume <uuid>`). |
| Hook reg + perms | `src/settings-builder.ts` + `buildAgentSettings()` in `ib-commands.ts` (~2163–2267); writes `settings.local.json` (`hooks` block + `permissions.allow/deny`) | Codex parallel: **`buildCodexLaunchArgs()` in `src/codex-config.ts`** (Phase 3, separate module — kept out of `ib-commands.ts` for unit-test isolation). Inline-`-c` payload builder (NOT an on-disk config writer), called from the codex branch of `start.sh` assembly in Phase 4. Output is one `-c 'hooks.<Event>=[...]'` flag per registered event (PreToolUse, SessionStart, UserPromptSubmit, Stop), with `command="<abs ib> hooks codex-<event> <agentId>"` interpolated. Per-spawn path-safety check on `<abs ib>` (no quotes/backslashes/control chars). No on-disk codex config file is created. |
| Permission `.md` merge | `src/agent-types.ts` (`_all.md`, `_non_coordinator.md`, `<type>.md`) | Shared source of truth; consumed by both writers. |
| Hook dispatch | `src/index.ts` routes `hook-check-path` / `hook-status` / `hooks intercept-task` / `hooks session-start` → `src/hooks/*.ts` | Add codex-shaped subcommands. |
| State detection | `detectAgentStates()` in `src/agents.ts` + `src/parse-state.ts` | **Claude-UI-specific** — branch on parsed cli. Prefer codex `SessionStart`/`Stop` hooks writing state deterministically over TUI scraping. |
| Watchdog | `src/watchdog.ts` `runPerAgentWatchdog` | Rate-limit bare-Enter / permission auto-accept / nudges assume Claude UI; codex needs its own signatures. |
| Ghostty attach | `src/ghostty.ts` `openInGhostty(tmuxSession)` | CLI-agnostic (attaches tmux) — "just works" for D2 once codex runs in tmux. |
| Info-panel rendering | `src/tui/info-panel.ts:120` (`Model: ${meta.model}`) and `src/tui/agent-tree.ts:64,93` | Render the raw model string verbatim (e.g. `claude:opus`); no special split required. |
| Config-dialog model edit | `src/tui/dialog-handler.ts:480–499` | Becomes a `select` dialog seeded with the §6.2 default set + "Custom…" entry. Cosmetic; defer to a later phase if needed. |

---

## 5. Design

### 5.1 Model string format & parsing (D1, D5, D6)

The model string is **always** `<cli>:<model>`. Bare names are rejected.

**Grammar:**
```
model-string := cli ":" model-rest
cli          := [A-Za-z][A-Za-z0-9-]*        ; alphanumeric+dash, must start with a letter
model-rest   := <everything after the FIRST ":">  ; greedy to end; preserved verbatim
```

- Split on the **first** colon, model is greedy-to-end. So `claude:claude-opus-4-7` → `{cli:"claude", model:"claude-opus-4-7"}`. Greedy-to-end is safe because no current claude/codex model id contains a colon.
- The `cli` half is compared **case-insensitive**, whitespace-trimmed, against `KNOWN_CLIS`. The `model` half is preserved verbatim (preserves case for `claude --model`).

**New module surface (`src/agent-cli.ts`):**
```ts
export type CodexBackedCli = "codex" | "fugu" | "lmstudio";
export type AgentCli = "claude" | CodexBackedCli | "agy";
export const KNOWN_CLIS: ReadonlySet<AgentCli>;

export interface ParsedModel { cli: AgentCli; model: string; }

/** Parse "<cli>:<model>". Throws if missing colon, malformed, or unknown cli. */
export function parseModel(input: string): ParsedModel;

/** Thin wrapper kept for back-compat callers. Equivalent to parseModel(model).cli. */
export function resolveCli(model: string): AgentCli;
```

**Validation order at spawn:**
1. `isValidModel(input)` — shell-safety syntactic check (widened to allow `:`).
2. `parseModel(input)` — throws on missing/wrong colon, malformed cli, or unknown cli (D6: hard-reject).
3. Pass `parseModel(input).model` to the selected CLI as the model ID. For `lmstudio:`, first resolve the comma-separated preferences against the local server in the configured order. Pass the selected ID at spawn and save it for resume. `lmstudio:` selects the unauthenticated loopback Responses provider documented in SPEC.md §18.3. `fugu:` selects the Sakana Responses provider.

**What Phase 0's code becomes:**
- `CODEX_MODELS`, `CODEX_MODEL_PREFIXES`, boundary-aware prefix matching → **DELETED**. No more inference.
- `resolveCli` → thin wrapper over `parseModel`.
- `isCodexModel(m)` → true for `codex:`, `fugu:`, and `lmstudio:`.

### 5.2 No new meta field for CLI; one new field for resume
- `model` stays the discriminator. `parseModel(meta.model).cli` is computed on demand.
- **`codex_session_id?: string`** (already added in Phase 0) on `AgentMeta`. Populated after first codex launch (captured from codex's rollout output / `~/.codex` state) for `codex resume`. `session_id` (the generated UUID) remains for claude.

### 5.3 Spawn (D2 + D4)

In `newAgent()`, branch the generated `start.sh` on `parseModel(model).cli`:
- **claude:** unchanged (except the model passed to `--model` is the parsed model half, not the raw `claude:opus`).
- **codex:** generate a `start.sh` that launches the canonical line from §3.3 in tmux (same `setsid … &` + `wait` skeleton, same pid-file capture). Store the codex PID in `claude.pid` for back-compat with the watchdog (or generalize to `agent.pid` with a back-compat read — decided in Phase 4).

Permission mapping reference (for claude callers translating intent):
| Claude `--permission-mode` | Codex equivalent |
|---|---|
| `acceptEdits` | `-a never`; pair with `-s danger-full-access` under the itsybitsy wrapper, or with the `itsybitsy_agent` permission profile (no `-s`) when that wrapper is disabled |
| `plan` | `-a untrusted -s read-only` |
| `bypassPermissions` / `--dangerously-skip-permissions` | `--dangerously-bypass-approvals-and-sandbox` (aka `--yolo`) |

### 5.4 Permissions → inline PreToolUse hook handler (D3 + D4)

Codex has no `permissions.allow/deny` array, no `--allowedTools` flag. We express our agent-type allow/deny lists as a **TypeScript PreToolUse handler** (`src/hooks/codex-pre-tool-use.ts`) dispatched from `src/index.ts`, registered with codex via inline `-c` flags at spawn time. Registering the handler requires no on-disk config changes.

At spawn (Phase 3), `buildCodexLaunchArgs()`:
1. Reads the SAME merged allow/deny lists (`_all.md` + `_non_coordinator.md` + `<type>.md`).
2. Resolves the absolute path to the `ib` binary (`<abs ib>`, e.g. `process.execPath` or a cached `which ib` result). **Path-safety check:** reject the spawn with a clear error if `<abs ib>` contains `'`, `"`, `\`, or control characters — these would break the TOML-in-shell quoting in the `-c` payload.
3. Generates one `-c` flag per registered hook event (PreToolUse + state-detection events from §5.6), each with the same shape:
   - `-c 'hooks.PreToolUse=[{matcher=".*",hooks=[{type="command",command="<abs ib> hooks codex-pre-tool-use <agentId>",timeout=30}]}]'`
   - `-c 'hooks.SessionStart=[{matcher=".*",hooks=[{type="command",command="<abs ib> hooks codex-session-start <agentId>",timeout=30,additionalContextLimit=0}]}]'` (`additionalContextLimit=0` so codex does not cut the role text down to a preview; step 6)
   - `-c 'hooks.UserPromptSubmit=[{matcher=".*",hooks=[{type="command",command="<abs ib> hooks codex-user-prompt-submit <agentId>",timeout=30}]}]'`
   - `-c 'hooks.Stop=[{matcher=".*",hooks=[{type="command",command="<abs ib> hooks codex-stop <agentId>",timeout=30}]}]'`
4. `model` (`-m`), invariant approval policy (`-a never`), and the enabled-mode sandbox policy (`-s danger-full-access` under the itsybitsy wrapper) are passed as CLI flags. Without the wrapper there is no `-s`; the `itsybitsy_agent` permission profile is defined and selected by inline `-c` flags (permission-profile addendum at the top). Per-spawn fail-open hardening: the `command=` value above invokes `ib` directly with no shell wrapper, so any non-zero exit before our handler runs (binary missing, dispatcher crash, `<agentId>` argv parse failure) results in codex fail-open. Mitigation lives in §5.5 (handler-level try/catch + a spawn-time precheck).
5. (Phase 4) Adds `<worktree>/.codex/` to the worktree's `.gitignore` to cover any incidental files (hook logs, sentinel files, future per-agent scratch). No `.codex/config.toml` is created by itsybitsy; if codex itself drops anything there it's gitignored. Slid out of Phase 3 — see Phase 4 in §6.
6. (Phase 4, revised 2026-09-24) Puts NO role text on the launch line. The codex SessionStart hook returns the role/session-start instructions (what `session-start.ts` injects for Claude, built by `buildAgentRoleBody()`) as `additionalContext`. Phase 4 originally wrote them to a per-agent `<worktree>/AGENTS.md`; that clobbered a repo-tracked `AGENTS.md`, so nothing is written into the worktree now (see the instructions addendum at the top).
7. The launcher leaves the user's Codex config in place. Codex owns the trust entry it writes after folder approval (§5.7).

**Trust:** `--dangerously-bypass-hook-trust` is passed on **every** spawn (hash-pinned trust requires this; the inline-`-c` payload's hash changes per spawn because `<agentId>` interpolates into it; see §3.2). User-approved bypass per D4.

**Launch-line length:** three inline `-c` payloads with absolute paths is ~600–800 bytes. macOS `ARG_MAX` is ~1 MB so we have several orders of magnitude of headroom; not a concern.

**Defense in depth:** Per Phase 2 follow-up, the hook fires for BOTH `Bash` AND `apply_patch` on v0.135.0 (issue #16732 appears resolved). The hook is the primary tool/path boundary in both modes. Enabled mode adds the itsybitsy Seatbelt profile with Codex set to `danger-full-access`. Disabled mode uses Codex's own sandbox through the `itsybitsy_agent` profile (`:workspace` plus the worktree's Git admin dir). That sandbox is broader than the shared path table on macOS: the temp dirs are writable, and `~/.codex/memories` was writable under the legacy `workspace-write`. See §5.5 for the authorization and path-extraction checks that gate both tool types.

### 5.5 Codex PreToolUse hook handler (D3 + D4)

New `src/hooks/codex-pre-tool-use.ts`, dispatched from `src/index.ts` via `ib hooks codex-pre-tool-use <agentId>`:

**Inputs (stdin JSON, verified empirically in Phase 2):**
- `tool_name` — `"Bash"`, `"apply_patch"`, MCP tool names, etc. An MCP tool is named `mcp__<server>__<tool>` (codex hooks docs: "an MCP name like `mcp__fs__read`"), the same form Claude Code uses, so one `toolsIgnoringPaths:` entry matches both CLIs (SPEC-PATH-ALLOWLIST.md, "Tools that skip path checks").
- `tool_input.command` — for Bash, the shell command string; for `apply_patch`, the full patch body including `*** Begin Patch` / `*** Add File: <path>` / `*** Update File: <path>` / `*** Delete File: <path>` / `*** End Patch` directives with target paths.
- `cwd` — the agent's worktree (already canonicalized; use directly for path comparisons, no symlink resolution needed).
- `session_id` — the codex rollout id (snake_case on v0.135.0). **Capture this into `meta.codex_session_id` on first hook firing** if the field is empty (Phase 7 resume support). **Defensively read both `session_id` AND `sessionId`** in case a future codex version renames the field (per reviewer #2 #7).
- `hook_event_name`, `turn_id`, `tool_use_id`, `model`, `permission_mode`, `transcript_path` — additional metadata; log but not used for the deny decision.

**Logic:**

1. Resolve agent-type allow/deny lists (same merged source as the claude-side hook): `_all.md` + `_non_coordinator.md` + `<type>.md`. Reuse the matcher logic as a shared library function (don't fork).
2. **Authorize before path checks.** A matching deny always wins. For `apply_patch`, test the raw tool name plus its `Write` and `Edit` aliases: a deny for any one blocks the call; otherwise an allow for any one admits the tool category. Other tools use their ordinary raw-name matching. No matching allow means deny.
3. **Shared path-isolation matcher** (current Phase B behavior): build the
   prepared table from the agent's frozen `meta.paths` plus Codex-appropriate
   runtime roots. A missing block defaults all member lists to empty; a partial
   object retains populated entries and defaults only its omitted members to
   empty, never to a wildcard. Do not add Claude's project-directory or
   scratchpad roots.
   - For `tool_name === "Bash"`, the shared scanner classifies recognizable
     literal path arguments and common write destinations and resolves them
     against that table. It provides readable early denials but is not a full
     shell parser; the Seatbelt profile is authoritative when enabled.
   - For `tool_name === "apply_patch"`, parse every Add/Update/Delete target
     and check each as a write through the same resolver. Deny if any target is
     rejected. There is no Codex-specific worktree-only fallback.
4. **Always include `permissionDecisionReason`** on deny (omitting it triggers a separate codex error path).

**Outputs (codex stdout contract, exit 0):**
- **Deny:** `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"<reason>"}}`. Confirmed in Phase 2 spike Q1 to silently block in interactive `-a never` mode (no modal).
- **Allow:** emit `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"allow","updatedInput":<echo of original tool_input>}}`. Standalone `permissionDecision: "allow"` is rejected by codex as "unsupported permissionDecision:allow" and FAIL-OPENs (Phase 2 spike B1). The echo-back-original-input pattern is a no-op rewrite, documented and verified working. **Alternative (Option B):** emit `{}` or no decision and rely on codex defaulting to allow. Empirically works but undocumented; keep Option A unless codex adds rewrite-detection telemetry, in which case flip.
- **Default (no match):** deny.

**Fail-open hardening (CRITICAL — codex's documented hook failure mode is FAIL-OPEN per `developers.openai.com/codex/hooks`):**
- Wrap ALL handler logic in a try/catch; emit a deny payload on ANY exception. Never let the process throw or exit non-zero.
- Validate `<agentId>` as the first argv before any other work; on parse failure emit deny and exit 0.
- Emit valid JSON to stdout on every code path. Never emit a partial JSON write.
- Out-of-process failures (binary missing from PATH, dispatcher crash before `codex-pre-tool-use.ts` runs) cannot be caught by the handler itself. Mitigations layered: (1) §5.4 step 2 resolves an ABSOLUTE path to `ib` at spawn time, eliminating PATH dependency. (2) The dispatcher in `src/index.ts` MUST itself be fail-open-safe — missing/invalid `<agentId>`, module-import failure, or any pre-handler error MUST emit a deny payload + `exit 0` (NOT `exit non-zero` — codex treats non-zero exit as fail-open crash). The `--dry-run` flag exists on the dispatcher in Phase 3. (3) (Phase 4) Spawn-time precheck *caller* runs `ib hooks codex-pre-tool-use --dry-run <agentId>` before launching codex; fail the spawn cleanly if the dispatcher doesn't resolve.

**Session-id capture (Phase 7 prep, reviewer #1 recommendation):**
- The PreToolUse handler captures `session_id` into `meta.codex_session_id` only on FIRST firing — but this misses sessions where the agent never triggers a tool call (rare but possible).
- The `SessionStart` handler (§5.6) is the right home for session-id capture: it ALWAYS fires regardless of tool calls. The PreToolUse handler should still capture defensively as a fallback (in case SessionStart fails or codex changes the event firing order).

`intercept-task` does **not** need a codex equivalent — codex has no `Task` tool. If/when we need to gate codex sub-agent spawning, use the `SubagentStart` event.

### 5.6 State detection (the hard part)

Codex API errors (2026-10-29): the observed `■ exceeded retry limit, last status: 429 Too Many Requests` and `■ Selected model is at capacity. Please try a different model.` banners now resolve to `api_error` through the existing watchdog terminal capture, live dashboard detection, and snapshot parser. No hook or additional polling is required. The shared detector strips ANSI and trailing blank padding, requires a Codex status footer, checks the last 15 logical lines, and ignores a banner followed by a newer prompt, assistant/tool output, error, activity marker, or completion/waiting sentinel. Earlier sentinels do not mask a later error; idle composer placeholders and unsent drafts do not clear it. The regression fixture (`src/fixtures/codex-retry-limit.txt`) is the unchanged error/chrome tail of the unwrapped quality-app snapshot from Codex v0.161.0 on 2026-10-26 at 19:25:12.843Z (14:25 CDT), with preceding task text omitted. The model-capacity fixture (`src/fixtures/codex-model-at-capacity.txt`) preserves the unchanged error/chrome tail of the circle-ci-locally unwrapped snapshot from 2026-10-29 at 22:28:20.392Z (17:28 CDT), with preceding task text omitted. The watchdog persists the result in the existing `tmux_api_error` transient field; it does not change stored lifecycle state. Detection only: Codex/Fugu automatic retry remains disabled, and usage-limit detection remains separate. Other Codex API errors and compaction remain deferred.

`parse-state.ts` greps Claude's TUI strings; codex's TUI differs. Two complementary tactics:
1. **Hook-driven state writes (preferred, deterministic):** wire codex's `SessionStart` → `running`, `UserPromptSubmit` → `running` (except `stopped`; added 2026-09-30 so a prompt — a human typing or `ib send` — starts a turn and ends a manager's `ib ack`, SPEC.md §8.5.2), `Stop` → `waiting`/`complete`, mirroring the Phase-42 deterministic flow (`ib hook-status` writes `state` to meta.json via `writeAgentState()`). Avoids brittle screen-scraping. The native `AGENTS.md` instructions can even tell the agent to emit specific markers if needed.
   - **`SessionStart` is also the primary session-id capture point** (reviewer #1 recommendation): it always fires regardless of whether the agent triggers a tool call. Handler reads `session_id` from stdin and writes `meta.codex_session_id` if empty. PreToolUse handler (§5.5) captures defensively as a fallback.
2. **Codex tmux overrides:** a small `parse-state-codex.ts` (or codex branch) for the override states the hooks can't capture (rate-limited, api_error, compacting) by matching codex's actual UI strings (gathered empirically in Phase 5 — formerly Phase 4). **Partially implemented (2026-05-31):** the `parseState()` dispatcher in `src/parse-state.ts` now detects codex output via `isCodexTmuxOutput()` (banner `"OpenAI Codex (v"` OR a tail status bar, see the footer shapes below) and routes to `parseCodexState()`, which recognizes the idle-prompt shape (a bare `›` line near the tail + status bar at the very end), the `WAITING` marker, the `"I HAVE COMPLETED THE GOAL"` completion sentinel, and Codex's active `Working (... esc to interrupt)` marker. **Footer shapes (updated 2026-09-30):** `isCodexStatusLine()` accepts (a) `"<model> <effort> · <path>"`; (b) `"<model> <effort> · Context N% left · weekly N% left"`, where the model prefix matches in any case because newer codex display-cases it (`GPT-6.1-Sol`) and can right-align a `"⚠ N warnings · f2 to view"` segment on the same line; (c) a key hint with a right-aligned gauge, `"tab to queue message      N% context left"`, which codex shows in place of the status line while a turn runs with a draft in the composer. Shape (c) has no model name and no `·`; the trailing `"N% context left"` is the anchor. Because (c) shows only during a turn, `parseCodexState()` returns `running` for it, which covers a long multi-line draft that pushes the `Working` line out of the last-15 window. Codex can run on usage credits after plan quota runs out. Its usage-limit upsell and `weekly 0% left` footer preserve normal state and watchdog delivery. **Still deferred:** compaction and Codex API-error patterns other than the retry-exhaustion and model-capacity banners documented above; these need captured evidence before detection is added. Snapshot evidence: `/Users/adamwulf/Developer/muse/muse-ios/.itsybitsy/agents/agent-2a4815af/debug-logs/snapshot-2026-05-31T19-31-32-456Z-waiting.txt` previously parsed as `state: 'unknown'` and now parses as `state: 'waiting'` (covered by `tests/parse-state.test.ts`).

All state-detection hooks are registered via the same inline-`-c` pattern as PreToolUse (§5.4 step 3): `-c 'hooks.SessionStart=[{matcher=".*",hooks=[{type="command",command="<abs ib> hooks codex-session-start <agentId>",timeout=30,additionalContextLimit=0}]}]'`, etc.

**Hook output contracts differ per event** (verified against `developers.openai.com/codex/hooks`):
- **PreToolUse** uses the `hookSpecificOutput.{hookEventName, permissionDecision, permissionDecisionReason, updatedInput}` envelope (§5.5).
- **SessionStart** uses `hookSpecificOutput.{hookEventName, additionalContext}`. `additionalContext` carries the agent's role text (instructions addendum at the top); the fail-open paths emit an empty `additionalContext`, which codex accepts as a valid no-op.
- **Stop** uses the **common-output-fields shape** (`continue`, `stopReason`, `systemMessage`, `suppressOutput` — all optional). It MUST NOT carry a `hookSpecificOutput` envelope: codex rejects that shape as `Stop hook (failed) — error: hook returned invalid stop hook JSON output`. The minimal valid no-op is `{}` (an empty JSON object). The state write to `meta.json` via `writeAgentState()` is the load-bearing side effect; the stdout payload is just contract compliance.

`detectAgentStates()` branches on `parseModel(meta.model).cli` to pick the codex path.

### 5.7 Watchdog

`runPerAgentWatchdog` branches on cli:
- Codex and Fugu can show a folder trust menu before the session starts. When “Trust and continue” is selected, the watchdog rechecks the visible pane under the session-write mutex and sends Enter. Codex saves the approval in the launching account’s `$CODEX_HOME/config.toml` (default `~/.codex/config.toml`) under `[projects."<path>"]` with `trust_level = "trusted"`. For a linked worktree Codex can display the main repository root as the scope of that decision. Tool approvals continue to use `-a never` and the configured hooks.
- Re-derive idle/nudge and rate-limit signatures from codex's UI/output (Phase 6 — formerly Phase 5).
- All providers share the outbox and session-write mutex. For Codex and Fugu, a blank pane, a failed capture or a visible folder menu leaves messages queued for a later drain.

### 5.8 Resume + lifecycle

- `resumeAgent()` branches: codex uses its session/rollout id (`codex resume <id>` / `--last`) read from `codex_session_id`. The `resume.sh` template is regenerated before launch. The SessionStart hook (`source: "resume"`) gives the resumed session its role text, rendered from the current frozen `meta.paths` / `meta.sandbox`; `ib sandbox refresh` first re-derives those fields from the current type layers, so the next hook run picks them up.
- kill / merge / diff / nuke are git- and tmux-level → unaffected.
- `openInGhostty` is tmux-level → unaffected (D2 satisfied for free).

---

## 6. Phased plan (each phase has an acceptance gate)

Every phase MUST end green on `bun test` + `bunx tsc --noEmit` before the next begins.

### Phase 0 — Model→CLI resolver + meta plumbing ✅ MERGED
Status: complete on `agent/codex-agent` (commits `ed91375` + `d59f171`).
- `src/agent-cli.ts` created with `AgentCli`, `resolveCli`, `isCodexModel`, plus the (now-obsolete) `CODEX_MODELS` set + prefix matching.
- `codex_session_id?: string` added to `AgentMeta` (`src/agents.ts:49`).
- `resolveCli` wired at the model-precedence seam (`ib-commands.ts:~2579`) — no behavior change yet (claude spawn byte-identical).
- **Note:** Phase 1 below will delete the `CODEX_MODELS`/prefix machinery this phase introduced and replace it with explicit parsing. That code was correct under the original D1 wording but is superseded by the new D1 (explicit prefix required).

### Phase 1 — Explicit `<cli>:<model>` format (the new D1) ✅ MERGED
Status: complete on `agent/codex-agent` (rebased onto main; reviewed by 2 worker reviewers, both APPROVE). Commits:
- `8c14eed` feat(codex): Phase 1 — parseModel + KNOWN_CLIS, drop bare-name prefix matching
- `90fc3f3` feat(codex): Phase 1 — route spawn/resume/coordinator through parseModel
- `138e85a` test(codex): Phase 1 — invert agent-cli tests + migrate fixtures to qualified models
- `a35d482` test(codex): post-rebase fixture migration to qualified `<cli>:<model>` (also fixes one test-isolation bug uncovered by Phase 1's strict validation)

Gate met: **3281 pass / 0 fail; tsc 0 errors.**

What landed (design intent from the original Phase 1 spec, all 10 steps):
1. ✅ `src/agent-cli.ts`: `parseModel` + `KNOWN_CLIS` added; `CODEX_MODELS` / `CODEX_MODEL_PREFIXES` / boundary-aware prefix matching DELETED (no more inference); `resolveCli` reduced to a thin wrapper over `parseModel(m).cli`; `isCodexModel` re-based on the parsed cli.
2. ✅ `src/validation.ts:14`: `isValidModel` regex widened to `^[a-zA-Z0-9._:-]+$`.
3. ✅ `src/config.ts:24,32`: `model` and `coordinator.model` defaults updated to `"claude:opus"`.
4. ✅ `src/ib-commands.ts`: spawn (newAgent) + resume (resumeAgent) now run `parseModel` in a try/catch that surfaces the D6 message on failure; the parsed **model half** (e.g. `"opus"`) is passed to `--model` rather than the raw qualified string; meta.json stores the **raw** qualified value verbatim. The `agentCli` const is kept (currently unused) as the Phase 4 spawn-branch seam.
5. ✅ `src/coordinator.ts:428`: parses `coordinator.model`; non-claude cli is HARD-REJECTED with `"codex coordinators not yet implemented; use claude:<model>"` (D9 stub — full codex-coordinator support lands later).
6. ✅ `src/agent-types.ts`: any non-empty `model:` frontmatter is validated via `parseModel` in `validateAllAgentTypes` (which the dashboard calls at startup), so a bare-name slip in `_all.md` / `_non_coordinator.md` / `<type>.md` surfaces with a clear file-name + parseModel error. The "empty `model:` = inherit" convention is preserved.
7. ✅ `src/config-command.ts:6,81`: replaced hard-coded `VALID_MODELS` allowlist with `parseModel + KNOWN_CLIS` validation.
8. ✅ `src/hooks/intercept-task.ts:32-38`: `isAcceptableTaskModel` uses `parseModel`; bare names + unknown CLIs are silently coerced to `""` (defensive carryover, documented).
9. ✅ `src/tui/info-panel.ts` + `src/tui/agent-tree.ts`: render `meta.model` verbatim (per D8 — already qualified post-Phase-1).
10. ✅ `src/agent-cli.test.ts`: all bare-name route tests inverted (now assert THROW); new `parseModel` tests cover split-on-first-colon, greedy model, colon-in-model, malformed cli, unknown cli throws with the D6 message regex.

Integration with main: rebase of `agent/codex-agent` onto main (`6143297`) replayed the 9 commits cleanly with 2 keep-both conflict resolutions in `src/ib-commands.ts` (Phase 0 resolver block kept alongside main's layered-walk comment, no semantic overlap). The agent-types loader × parseModel integration was verified by both reviewers as the highest-value check.

User-facing follow-up (per D5, your call): any bare-name `model:` value in your installed `~/.itsybitsy/agent-types/*.md` or `~/.itsybitsy/config.json` will now be rejected at `ib watch` startup with a clear error. Migrate to the qualified `<cli>:<model>` form by hand.

### Phase 2 — Spike: verify interactive codex + deny semantics (manual) ✅ MERGED
Status: complete on `agent/codex-agent`. Three commits:
- `64b8202` docs(codex): Phase 2 spike findings — silent-deny + inline-c hook registration (+320)
- `736b8b2` docs(codex): Phase 2 — add canonical-launch-line TL;DR to spike findings (+41)
- `a808fce` docs(codex): Phase 2 follow-up — apply_patch sandbox boundary verified on v0.135.0 (+173)

Gate met: findings folded into `CODEX-CLI-NOTES.md` (+534 lines) AND this SPEC (§3.1, §3.2, §3.3, §4 seam table, §5.4, §5.5, §5.6, §7 risks all updated). NO code changes (per gate spec).

Verified empirically on `codex-cli 0.135.0`, ChatGPT-auth, `gpt-5.4-mini`:
1. ✅ **THE CRUX (Q1):** `permissionDecision: "deny"` blocks silently in interactive `-a never` mode. No modal, no approval UI. D4 confirmed end-to-end. Two worker reviewers (general + adversarial) both validated the evidence.
2. ✅ **Q2 (worktree hook fires):** In the Phase 2 spike, inline `-c hooks.PreToolUse=[...]` registered hooks without creating a worktree config or adding user trust entries. Current folder-menu handling is described in §5.7.
3. ✅ **Q3 (session-id):** captured from PreToolUse stdin (`session_id` field) AND from `SessionStart` stdin (preferred — always fires). Rollout files at `~/.codex/sessions/YYYY/MM/DD/rollout-<ISO>-<UUID>.jsonl` as fallback. `codex resume <UUID>` re-attaches.
4. ✅ **Q4 (launch line):** `-C <worktree>` is optional; Codex model availability is server/account-defined, so ib passes the requested model through instead of maintaining a spawn-time allow-list; hook registration moves from on-disk → inline `-c`. See §3.3 for the verified line.

Phase 2 follow-up (apply_patch + sandbox) flipped two SPEC assumptions:
- **`apply_patch` DOES fire PreToolUse on v0.135.0** (issue #16732 appears resolved). The hook receives the full patch body with target paths in `tool_input.command`. itsybitsy's hook handler gates BOTH Bash AND file edits.
- **`-s workspace-write` allows writes to `/tmp`, `$TMPDIR`, `~/.codex/memories` by default.** Sandbox is leaky on macOS; the hook is the primary boundary.

Reviewer #2 raised 11 issues; manager triage merged 5 actionable items into the SPEC patch (#7 field-name stability, #10 SPEC patch completeness across §3.1/§4/§6/§5.6, #11 reframe inferences as observations, plus #3 path-safety preconditions and #2 fail-open coverage outside TypeScript). Items #4/#5 (bypass-trust blast radius / CODEX_HOME symlink workaround) explicitly closed by user direction — NOT pursued.

### Phase 3 — Codex inline-`-c` launch builder + hook handler (HANDLERS-ONLY)
Scope clarification (post-Phase-3 review, 2026-05-30): three spawn-co-located deliverables originally listed here have been **moved to Phase 4** because they live in `src/ib-commands.ts` alongside the start.sh assembly — implementing them in Phase 3 would have required a partial spawn-path edit that Phase 4 must rewrite anyway. The moved items are: (i) `<worktree>/.codex/` gitignore wiring, (ii) per-agent `<worktree>/AGENTS.md` generation, (iii) spawn-time `--dry-run` precheck *caller* (the `--dry-run` *flag* itself ships in Phase 3 on the dispatcher; only the caller-side invocation slides). See Phase 4 below.

- `buildCodexLaunchArgs()` in `src/codex-config.ts` returns the inline-`-c` flag array per §5.4. Reads merged allow/deny lists from `_all.md` + `_non_coordinator.md` + `<type>.md`; resolves `<abs ib>` with path-safety check (no `'`, `"`, `\`, or control chars); emits one `-c 'hooks.<event>=[{...}]'` per registered event (PreToolUse + SessionStart + UserPromptSubmit + Stop).
- `src/hooks/codex-pre-tool-use.ts` implements the allow/deny handler per §5.5: reads stdin JSON; applies matching deny patterns before allow or path checks; extracts paths from `tool_input.command` for BOTH Bash (existing shell parser) AND `apply_patch` (parse `*** Add/Update/Delete File:` directives); emits `permissionDecision: "deny"` (with `permissionDecisionReason`) OR `permissionDecision: "allow"` paired with `updatedInput` echoing the original `tool_input`; defaults to deny. For apply_patch, raw-name and `Write`/`Edit` aliases all participate in tool authorization before every target is path-checked. Wraps ALL logic in try/catch and emits deny on exception (codex fail-open mitigation).
- `src/hooks/codex-session-start.ts` + `src/hooks/codex-stop.ts` for state-detection (per §5.6) — write `state` to meta.json via `writeAgentState()`; SessionStart additionally captures `session_id` into `meta.codex_session_id` if empty (with `sessionId` defensive fallback). Concurrent writes to `meta.json` MUST use a per-write unique tmp suffix (e.g. `metaPath + ".tmp." + crypto.randomUUID()`) to avoid clobbering racing mutations from PreToolUse-driven captures.
- `src/index.ts` routes `hooks codex-pre-tool-use` / `hooks codex-session-start` / `hooks codex-stop` → the new handlers, including the `--dry-run` flag (caller-side invocation in Phase 4). **The dispatcher itself MUST be fail-open-safe:** missing/invalid `<agentId>`, module-import failure, or any other dispatcher-level error MUST emit a deny payload to stdout and `exit 0`, never `exit non-zero`. Codex treats any non-zero dispatcher exit as a fail-open hook crash (tool call proceeds).
- **Gate:** unit tests asserting (a) `buildCodexLaunchArgs()` produces well-formed `-c` payloads (parseable TOML; correct event names; correct command interpolation); (b) path-safety rejection fires for unsafe `<abs ib>` paths; (c) the handler's allow/deny matches the merged `.md` lists for Bash AND apply_patch tool calls — including a regression guard that apply_patch to `/private/tmp` is DENIED (the path-isolation branch MUST require target inside worktree, NOT fall through to `checkPathAccess`'s legacy permissive branch); (d) the codex JSON contract is correct (deny with reason; allow + echo-back `updatedInput`); (e) the handler emits deny on uncaught exception AND the dispatcher emits deny on missing/invalid agentId or module-import failure; (f) SessionStart handler writes `codex_session_id` to meta.json on first firing; (g) defensive `sessionId`/`session_id` read works; (h) two concurrent `meta.json` writes (writeAgentState + captureCodexSessionId) both land via unique tmp suffix. Manual verification deferred to Phase 4 once spawn path is wired.

**apply_patch authorization contract (clarified after integration audit):** the
PreToolUse handler evaluates tool denies before tool allows or paths. It checks
the raw `apply_patch` name and the `Write` and `Edit` aliases; any matching deny
wins, while an allow for any of those names admits the tool category. It then
extracts every target path from the patch body and checks each as a write
against the shared deny-by-default table (`meta.paths` plus Codex runtime
roots). Any rejected target rejects the whole patch. The mandatory default
Write/Edit floor therefore continues to allow normal agent patches subject to
path enforcement, while type-authored denies can forbid patch editing without
changing sandbox flags.

### Phase 4 — Spawn path (headed, in tmux)
- Branch `start.sh` assembly in `newAgent()` on `parseModel(model).cli` → launch the canonical line from §3.3. Capture PID + codex session id → meta (`codex_session_id`).
- **Moved from Phase 3 (handler infrastructure landed in Phase 3, spawn wiring lands here):**
  - `<worktree>/.codex/` added to the worktree's `.gitignore` (covers incidental files even though we don't write a `config.toml`).
  - Per-agent `<worktree>/AGENTS.md` generated with role/session-start instructions (Claude-side equivalent: `session-start.ts` injection).
  - Spawn-time precheck *caller*: invoke `ib hooks codex-pre-tool-use --dry-run <agentId>` (and the SessionStart + Stop counterparts) before launching codex; fail the spawn cleanly if any dispatcher doesn't resolve (out-of-process fail-open mitigation; the `--dry-run` flag itself shipped in Phase 3).
- **Gate:** `ib new-agent --model "codex:<model>" "task"` spawns a codex agent visible in `ib list` / dashboard; `C` opens it in Ghostty as a live interactive session; it performs an allow-listed action; it never prompts. The spawn-time precheck fires (verify by temporarily breaking the dispatcher in a test branch — spawn must refuse). `.gitignore` contains `.codex/`; `AGENTS.md` is generated in the worktree. Claude agents unaffected.

### Phase 5 — State detection for Codex

Phase 3 hooks supply the stored running, waiting and complete states. The terminal parser recognizes captured retry-exhaustion and model-capacity errors (§5.6). The dashboard and watchdog preserve normal operation on credits when Codex displays its usage upsell or `weekly 0% left`. Compaction and additional API-error signatures await captured examples.

### Phase 6 — Watchdog for codex ✅ MERGED
Status: complete on `agent/codex-agent`. Two commits:
- `bd9bb9b` feat(codex): Phase 6 — gate watchdog claude-specific behaviors on parseModel(meta.model).cli
- `ae31787` test(codex): Phase 6 — watchdog codex-agent regression tests

What landed: `runPerAgentWatchdog` gates three Claude-specific behaviors (`handleRateLimited`, `handleApiError`, permission auto-accept) behind a `classifyAgentCli(meta)` helper = `parseModel(meta.model).cli`. The outbox drain, `fs.watch` coalescing, `runSessionExclusive` mutex, nudge timing, and notification routing stay CLI-agnostic. Regression tests cover the gating + ensure claude agents still hit the gated paths.

Codex uses its stored running, waiting and complete states together with the terminal overrides in §5.6. An upsell or exhausted weekly plan gauge permits ordinary watchdog delivery on credits. The watchdog uses command-completion records from the live rollout to start a new turn when a background shell exits while the agent is `waiting` or `complete` (SPEC.md §8.5). The SessionStart hook supplies the rollout identity. This was verified with CLI 0.174.0 in paginated history mode.

### Phase 7 — Resume + lifecycle ✅ MERGED
Status: complete on `agent/codex-agent`. Five commits:
- `f2c10ae` feat(codex): Phase 7 — buildCodexResumeContent helper
- `86077a0` feat(codex): Phase 7 — drop blanket reject in resumeAgent; branch on resumeCli
- `5e3b903` feat(codex): Phase 7 — resume-time dispatcher precheck
- `0cd1d02` test(codex): Phase 7 — codex resume unit + integration tests
- `8c5a395` test(codex): Phase 7 — claude resume.sh byte-snapshot regression guard

What landed: `resumeAgent()` in `src/ib-commands.ts` branches on `parseModel(meta.model).cli`. The codex path validates `meta.codex_session_id` (populated by the SessionStart hook on first spawn), runs the same spawn-time dispatcher precheck as `newAgent()`, then generates a codex-shaped `resume.sh` via `buildCodexResumeContent` invoking `codex resume "<UUID>"` with re-passed inline `-c` hook flags + sandbox/approval/trust flags. Same SIGHUP-ignore insulation + `ib write-pid` PID capture as `start.sh`. The claude path is unchanged — byte-snapshot-guarded at `tests/fixtures/claude-resume-sh-baseline.sh` so any drift fails CI. retire/merge/diff/nuke are git+tmux-level and unaffected.

### Phase 8 — Docs, SPEC.md, tests ✅ MERGED
Merged on `agent/codex-agent` (3 commits, +297/-13 LOC across SPEC.md / CLAUDE.md / SPEC-CODEX-MODEL.md):
- `9da9d6b` docs(codex): Phase 8 — add SPEC.md §18 Codex CLI as Alternative Agent Model (+231)
- `88e3ede` docs(codex): Phase 8 — update CLAUDE.md implementation notes with codex pieces (+38/-2)
- `eb65760` docs(codex): Phase 8 — update SPEC-CODEX-MODEL.md status: Phases 0-4+6+7 merged + Phase 8 in flight

Scope (delivered): docs-only fold-in of the codex CLI design into project `SPEC.md` (new §18, 15 subsections 18.1–18.15 summarizing this SPEC), parallel updates to `CLAUDE.md` "itsybitsy Implementation Notes" (new sections for codex hook handlers / codex spawn-resume helpers / codex launch line builder, plus appended codex paragraphs to existing Hooks / ib-commands / State detection flow sections + a parallel pointer in the Behavioral Specification block), and the §6 + status-block updates here.

Gate met: SPEC.md §18 present with all 15 subsections; CLAUDE.md mentions codex implementation across 5 locations; test count unchanged at 3657 pass / 0 fail; `bunx tsc --noEmit` clean.

---

## 7. Risks / open questions

1. ~~**THE CRUX (Phase 2 gate):** does interactive `codex -a never` + deny hook block silently (no modal)?~~ **RESOLVED (Phase 2 spike Q1).** Silent deny confirmed end-to-end on v0.135.0 in interactive tmux. D4 holds.
2. ~~**`apply_patch` doesn't fire PreToolUse hooks** (openai/codex#16732).~~ **RESOLVED (Phase 2 follow-up).** apply_patch DOES fire PreToolUse on v0.135.0 with the full patch body in `tool_input.command`. Our hook handler gates both Bash AND file edits. Note: `-s workspace-write` is leaky on macOS (permits `/tmp`, `$TMPDIR`, `~/.codex/memories` by default) — the hook MUST do path-isolation; sandbox alone is insufficient.
3. **Hash-pinned trust + mandatory bypass.** Every spawn must pass `--dangerously-bypass-hook-trust`; without it our inline `-c` hook silently disables itself. There is no config-key to pre-trust by hash. Codified in `buildCodexLaunchArgs()` per §5.4. User-accepted bypass per D4. Scope of the flag was not empirically tested beyond hook-trust (reviewer #2 #4 closed by user as not pursued); revisit if codex's release notes ever change the flag's semantics.
4. **No hot-reload.** Codex config/hook edits require a fresh session. Mutating an agent's permissions mid-session means killing+respawning, not editing.
5. **`SubagentStart` is documented but not battle-tested** (issues #14754/#18888). If/when we need to gate codex sub-agent spawning, plan to verify it fires reliably before relying on it.
6. **State-detection brittleness.** Prefer hook-driven deterministic state over scraping codex's TUI; treat tmux overrides as a thin supplement. (Phase 5.)
7. **Codex version drift.** All facts pinned to v0.135.0; flags/contracts may change. Add a `codex --version` check at spawn and stamp it in meta.json so we can correlate state-detection failures against version bumps (reviewer #2 #7). Defensively read hook-payload fields (`session_id` AND `sessionId`) to survive snake_case → camelCase renames.
8. **`PermissionRequest` event.** Codex's docs show `permissionDecision: ask` only on `PermissionRequest`, not `PreToolUse` (research §B3 / §C). With `-a never` + deny-by-default our hook returns only allow/deny; we should never see `PermissionRequest`. **Verified in Phase 2 spike** — never observed during interactive testing.
9. **No `--allowedTools` / `--disallowedTools` / `permissions.allow/deny`.** The inline-`-c` PreToolUse handler is the only path. (Architecturally fine, but more code than Claude needs.)
10. **Persisted folder trust.** Hook registration requires no trust entries. When the watchdog accepts the folder menu, Codex can add an entry for the displayed trust scope. Future sessions can reuse it, including after the agent is retired.
11. **Codex hook contract is FAIL-OPEN (Phase 2 spike B1).** `permissionDecision: "allow"` requires being paired with `updatedInput` (a no-op echo-back rewrite is the safe expression of explicit allow). Standalone allow / crashes / malformed JSON / unsupported decisions ALL result in the tool call PROCEEDING per the documented behavior at `developers.openai.com/codex/hooks`. Our handler must: (a) wrap all logic in try/catch + emit deny on exception; (b) resolve `<abs ib>` at spawn time (no PATH dependency); (c) validate `<agentId>` argv before any other work; (d) include a spawn-time precheck (`--dry-run`) to verify dispatcher resolves. Monitor hook-fail rate via PostToolUse or external telemetry to detect gating regressions in production.
12. **Codex model availability is account/server-defined (Phase 2 spike Q4, updated).** ib cannot reliably pre-validate model availability client-side because ChatGPT-plan and API-key accounts can expose different model sets. Validate selector syntax, pass the requested model to Codex, and surface Codex's server-side error in the TUI if the model is rejected.
13. **`CODEX_HOME` relocation breaks auth (Phase 2 spike B2).** No `auth.json` in the redirected home → first-time-login flow every spawn. Decided **NOT pursued** (per user direction — no symlink workaround either). Global `~/.codex/` is the chosen home; per-agent isolation comes from cwd + inline-`-c` hooks + the path-isolation matcher in the handler.
14. **Inline-`-c` TOML-in-shell path safety (reviewer #2 #3).** The `<abs ib>` path is interpolated into a TOML string literal inside a shell single-quoted argument. `buildCodexLaunchArgs()` must reject the spawn if `<abs ib>` contains `'`, `"`, `\`, or control characters. itsybitsy's default install paths are safe; this guards against user-customized installs in paths with apostrophes or quotes.
15. **Q2 negative-result methodology has residual confound (reviewer #2 #1).** The "on-disk config.toml is silently ignored without trust" finding was tested with potentially-different script paths between arms and without a clean-`~/.codex/`-per-arm protocol. The PRACTICAL conclusion (use inline `-c`) is unaffected because we picked inline-`-c` for its own merits, not because the on-disk path is definitively broken. Treat "on-disk path status" as UNVERIFIED rather than KNOWN-BROKEN; revisit only if a future codex version changes the trust model and we want to re-evaluate.

---

## 8. Process

- This SPEC is the **single design source of truth**. Supporting docs (`SETTINGS-HOOKS-RESEARCH.md`, `MODEL-NAME-FORMAT-PROPOSAL.md`, `CODEX-CLI-NOTES.md`) are evidence-only.
- **Any exploratory agent that surfaces a load-bearing finding triggers a SPEC update before the next implementation phase starts.** This SPEC was rewritten on 2026-05-30 to fold in the settings/hooks research (commit `d3c6c3d`) and the model-name format proposal (commit `bc88426`). Future research rounds follow the same rule.
- Phase commits land on `agent/codex-agent`; reviewed by 2 worker reviewers (one adversarial) before merge per `CLAUDE.md`.
