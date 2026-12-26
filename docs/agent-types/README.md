# Agent Type Definitions

These `.md` files are the canonical agent type definitions for itsybitsy's built-in types (`manager`, `worker`, `repo-coordinator`) and layer files (`_all`, `_non_coordinator`, `system-coordinator`). They are embedded in the itsybitsy binary at build time and auto-populated to `~/.itsybitsy/agent-types/` on first run.

## How it works

- On first run, itsybitsy creates `~/.itsybitsy/agent-types/` and writes the embedded templates to disk.
- At runtime, itsybitsy loads agent types from `~/.itsybitsy/agent-types/` — that directory is the sole source of truth.
- Editing these files in `docs/agent-types/` will only affect future binary builds. To change agent behavior for an existing install, edit the files in `~/.itsybitsy/agent-types/` directly.

## Customizing agent types

To modify a built-in type, edit the file in `~/.itsybitsy/agent-types/` directly:

```sh
$EDITOR ~/.itsybitsy/agent-types/worker.md
```

To create a custom type, add a new `.md` file (e.g., `~/.itsybitsy/agent-types/researcher.md`) and use `--type researcher` when spawning agents.

### Use LM Studio for an agent type

Start LM Studio's server on `127.0.0.1:1234` with authentication off. Find the
exact model ID with the model-list request.

```sh
curl --noproxy 127.0.0.1 http://127.0.0.1:1234/v1/models
```

Set one ID or a comma-separated list of IDs in the agent type's frontmatter,
with the preferred model first. For example, `local-worker.md` can inherit
`worker` and use either of two local models.

```yaml
---
name: local-worker
inherits: worker
model: lmstudio:openai/gpt-oss-20b,qwen/qwen4-35b-a3b
---
```

Spawn it with `ib new-agent --type local-worker "your task"`. Codex sends
inference requests to the running server's `/v1/responses` endpoint and keeps
the same provider on resume. Use a model that supports tool calling for coding
tasks. A model loaded Just-in-Time reports its active context window once LM
Studio loads it.

Each new agent uses the first ID in your list that the local server advertises
in `/v1/models`. IDs are case-sensitive. Commas separate choices, so give
a model with a comma in its custom ID a comma-free alias in LM Studio.
In this example, a laptop advertising
both models uses `openai/gpt-oss-20b`. A laptop advertising only the Qwen model
uses that one. If none match, creation stops and reports the requested IDs.
Resume uses the ID chosen at creation. When Just-in-Time loading is disabled,
load a listed model before creating the agent.

`ib watch` fetches LM Studio's native model list at startup and once a minute.
The header light is green on a successful response and red when the API is
unavailable. The poll also refreshes the context windows of loaded models for
launches in the dashboard. If you want Codex to use an updated context window,
wait for the next poll after changing it. A standalone `ib` launch or resume
queries the native list on demand for the context window.
Codex applies the window when opening a session and may cap it at the maximum
allowed by its model catalog.
For example, Codex 0.165 caps model IDs missing from its catalog at 272,000 tokens.

## Restoring defaults

To restore any missing built-in types without overwriting your customizations, run:

```sh
ib init-types
```

To fully reset to defaults, delete the directory and run `ib init-types`:

```sh
rm -rf ~/.itsybitsy/agent-types
ib init-types
```

## Inheriting from another type (`inherits:`)

A type can build on top of another by declaring `inherits: <parent-type>` in its frontmatter. The parent name is a filename (no `.md`) in the same `~/.itsybitsy/agent-types/` directory. The chain is resolved parent-first; scalar fields declared in the child **override** the parent, while `permissions.allow` and `permissions.deny` lists are **unioned** across the entire chain (deduplicated via `Set`). The `paths:` (`allowRead` / `allowWrite` / `deny`) and `sandbox:` list fields and the `toolsIgnoringPaths:` list are likewise **unioned** across the chain; `repos` **replaces** (not merge) when the child declares it. The markdown bodies **concatenate** root-first: oldest ancestor body first, each descendant's body appended below, joined by blank lines. Empty bodies in the chain are skipped, so a middle ancestor that only customizes frontmatter doesn't introduce stray whitespace.

**Multi-level chains** are fully supported. Given `researcher inherits assistant` and `assistant inherits manager`, `loadAgentType("researcher")` walks all three files and produces a merged type with: permissions unioned across manager + assistant + researcher, scalar fields taking the nearest-present value (descendants winning), and a body of `manager body \n\n assistant body \n\n researcher body`. Cycles at any depth (`A → B → C → A`) and missing parents are detected at `ib watch` startup.

**`{{#if}}` block boundaries.** Each file should keep its `{{#if condition}}...{{/if}}` blocks self-contained. Under body concatenation the interpolator sees the joined string, so an `{{#if}}` opened in an ancestor and closed in a descendant will technically resolve — but it silently couples the two files together and is confusing to read. Treat each type file's body as a complete, independent template.

Example — `researcher.md` inheriting from `worker` and adding WebFetch/WebSearch:

```markdown
---
name: researcher
description: Specialized research worker
inherits: worker
icon: 🔍
permissions:
  allow:
    - WebFetch
    - WebSearch
---

## Research Notes

Use the web tools to investigate. Worker-level Bash and filesystem access
is inherited from `worker.md`.
```

Rules:

- **`name` and `spawnable` are never inherited.** The resolved `name` is always the filename (basename minus `.md`); `spawnable` is always read from the type file's own frontmatter. A type that wants to be non-spawnable must say so in its own file.
- **Layer files (`spawnable: false`) cannot use `inherits:`.** A layer inheriting another type's body would silently prepend that body to every spawned agent's prompt. Validation rejects this combination.
- **Cycles and missing parents are errors.** `A → B → A`, self-inheritance, or pointing `inherits:` at a file that doesn't exist all surface as errors at `ib watch` startup via `validateAllAgentTypes`.
- **Empty-string `inherits: ""` is treated as absent** (no parent). Matches the `model: ""` → inherit convention.

## Restricting a type to specific repos (`repos:`)

A type can declare a `repos:` list to restrict which registered repos it may be spawned in. The value must be a non-empty YAML list of strings — each entry matches either the repo's basename or its registered nickname.

Example — a type that can only run in `muse-ios` or `muse-mac`:

```markdown
---
name: muse-dev
description: Dev helper scoped to the muse repos
inherits: manager
repos: [muse-ios, muse-mac]
---

...
```

From any other repo, `ib new-agent --type muse-dev "task"` fails with an explicit error message before any worktree or tmux session is created — a rejection leaves no residue.

Rules:

- **`repos: []` (empty list) is rejected at validation.** An unspawnable type is almost always a YAML typo rather than an intentional setting, and failing loudly at `ib watch` startup beats silently disabling a type.
- **Bare-string `repos: muse-ios` is rejected.** Use `repos: [muse-ios]` or a multi-line list.
- **Case-sensitive** matching. Entries are trimmed of surrounding whitespace.
- Inheritable via `inherits:` — the child's `repos:` replaces the parent's list entirely. To undo a parent's restriction, either remove `inherits:` or use an intermediate parent without `repos`. There is no sentinel-string escape hatch in v1.
- The check runs after `loadAgentType` so inherited restrictions are honored, and before the coordinator idempotency check so a restricted `repo-coordinator.md` fails loudly in the wrong repo rather than silently succeeding.

## Sandboxing defaults to enabled (`sandbox:` / `paths:`)

Agent types may set `sandbox: true` or `sandbox: false`. If no applicable file specifies a value, sandboxing defaults to `true`. The detailed object form also accepts an `enabled` boolean alongside `rawAllow` and `domains`:

```yaml
inherits: manager
sandbox:
  enabled: false
  domains:
    - example.com
```

The most specific explicit value wins: `_all.md` → `_non_coordinator.md` (except coordinators) → oldest ancestor → child type. A child can turn sandboxing off or back on. Omitting `sandbox` or adding only sandbox lists inherits the existing setting. The `rawAllow` and `domains` lists continue to union across all applicable files, including when a boolean shorthand overrides enablement. A deny in `rawAllow` must be one top-level `(deny …)` rule without its own `(with message …)`: itsybitsy adds the launch's attribution tag to every deny, so the kernel-denial collector can attribute its reports. A deny nested in another form is a validation error.

Entries in `domains` take these forms:

| Entry | Allows |
|---|---|
| `github.com` | that exact name, not its subdomains |
| `"*.github.com"` | every subdomain at any depth, not `github.com` itself |
| `"*.gov"` | every domain in that TLD |
| `"*"` | every domain |

Every form allows ports 80 and 443 only, and none allows a raw IP address.

Quote an entry that starts with `*`. An unquoted `*` still allows every domain for ordinary agents, but it is not valid YAML, and the system coordinator's strict read of `_all.md` and `system-coordinator.md` fails on it.

When enabled, repository agents and per-repository coordinators run inside the itsybitsy `sandbox-exec` profile and egress proxy; the resolved path configuration supplies the coarse kernel rules, while hooks enforce agent-type tool permissions and fine-grained paths. Failure to establish the enabled wrapper or proxy stops launch. With explicit `false`, only the itsybitsy wrapper, proxy, and kernel-denial collector are skipped, restoring pre-sandbox process behavior. Hooks remain active and resolve every tool allow/deny without native user prompts in both modes.

CLI details are fixed by that contract: Codex/Fugu always use `-a never`, with `-s danger-full-access` under the itsybitsy wrapper. When the wrapper is off they use no `-s` but an inline `itsybitsy_agent` Codex permission profile. It extends `:workspace`, enables network, and adds a write grant for the worktree's exact Git admin dir so `git commit` works. It replaces the earlier `-s workspace-write`. The existing `--add-dir` grants, including the whole common Git dir, are unchanged. No Codex config file is written, and live checks of this profile have not passed yet (see [SPEC-CODEX-MODEL.md](../../SPEC-CODEX-MODEL.md)). Agy always uses `--dangerously-skip-permissions --mode=accept-edits`, retaining its fail-closed hooks in both modes. Claude adds `--dangerously-skip-permissions` only when the kernel is enabled; when disabled it emits neither that flag nor `--permission-mode`. Claude PreToolUse explicitly allows or denies before native permission resolution, checking `permissions.deny` first, so neither mode prompts. The global `@system` coordinator remains outside this rollout.

New agents freeze the resolved value in `meta.json`; resume uses that frozen policy. After editing a type, use `ib sandbox refresh <id>` from an unsandboxed operator session to apply the current policy and restart an existing agent. Non-boolean enablement values are validation errors; valid overrides are accepted by `ib init-types --check`.

## MCP tools that skip path checks (`toolsIgnoringPaths:`)

The PreToolUse hooks treat a `path`, `file_path` or `notebook_path` argument on any tool as a local file and check it against `paths:`. Some MCP tools use those names for something else: sosumi's `fetchAppleDocumentation` takes `path: "/documentation/xcode/..."`, a page on Apple's site, and is denied as a local path. List such tools under `toolsIgnoringPaths:` to skip the path checks for their calls:

```yaml
permissions:
  allow:
    - mcp__sosumi__fetchAppleDocumentation
toolsIgnoringPaths:
  - "mcp__sosumi__*"
```

- **Entries** are an exact MCP tool name, `mcp__<server>__<tool>`, or a whole server, `mcp__<server>__*` (one trailing `*` only). Anything else is a validation error, including built-in tools (`Read`, `Bash`, `Write`, `Glob`, ...), a bare `*`, `mcp__*`, an empty server name, and a `*` anywhere but the end. Built-in tools can never skip path checks. The loader drops invalid entries instead of honoring them. A spawn logs a warning for each dropped entry ([docs/implementation-notes.md](../implementation-notes.md) says where it appears), and `ib watch` lists the errors at startup.
- **Only the path checks are skipped.** The tool must still be in `permissions.allow`, and a matching `permissions.deny` entry still denies it. The hooks match `permissions.allow` and `permissions.deny` by exact tool name, so name each MCP tool exactly in both. To deny a whole server, list each of its tools. The `mcp__<server>__*` form is honored only in `toolsIgnoringPaths`.
- **Merging:** unioned across `inherits:` and across `_all.md`, `_non_coordinator.md` (except coordinators) and the type, like `permissions.allow`.
- **When a change applies:** Claude agents freeze the list in `meta.json` at spawn, at the same moment their allow list is written to `settings.local.json`.
  - For non-coordinator Claude agents, `/respawn` (`ib respawn`), `ib resume`, `ib rehire` and `ib sandbox refresh` keep the spawn-time list. (`/respawn` on such an agent is a pause plus resume: it re-reads the type's instructions but keeps `meta.json`.) Only a new spawn applies an edit.
  - A repo coordinator picks it up on a reset (`R` in `ib watch`, `ib resume`, or `/respawn` on the coordinator). Rehiring a coordinator keeps its archived list.
  - Codex agents pick it up on their next tool call: they resolve it from the type files the way they resolve their allow list.
  - `@system` reads it live from `_all.md` and `system-coordinator.md`, like its `paths:`, so removing a tool takes effect on its next tool call. Its allow list, though, is written only when `@system` launches: a tool that is not yet in that launch-time allow list stays denied (e.g. `Tool not in allow list: Read`) until `@system` restarts.
  - Claude agents that were running before this feature have no list and need a new spawn.
  - Agy needs no entry: it passes an MCP call to the path check without its arguments.

See SPEC-PATH-ALLOWLIST.md, "Tools that skip path checks", for the hook order.

## Context-threshold autoprompt (`autoprompt:` / `autothreshold:`)

An agent type (or layer file) can automatically send a prompt to an agent whenever its remaining context window crosses configured percentage thresholds:

```yaml
autoprompt: This is the text of the autoprompt, you have {CONTEXT} percent context left.
autothreshold: 50,30,20,10
```

- **`autoprompt`**: single-line string sent to the agent via the watchdog outbox (displayed as `[sent by watchdog]: ...`). YAML block scalars (`|`, `>`) are not supported and are rejected by validation. Every `{CONTEXT}` placeholder in the string is replaced with the agent's current rounded remaining context percentage (integer `0`–`100`).
- **`autothreshold`**: remaining-context percentage thresholds (`0`–`100`). Accepts a comma-separated list (`50,30,20,10`), a single number (`25`), an inline YAML list (`[50, 30, 20, 10]`), or an indented multi-line YAML list (`  - 50`). Entries are deduplicated and sorted descending.
- **Triggering and re-arming**:
  - Threshold comparisons use the exact reported remaining percentage (rounding is applied only when substituting `{CONTEXT}`). Each threshold fires once when remaining context drops to or below it (`remainingPct <= threshold`) while the agent is `running` or `waiting`. Completed, stopped, compacting (Claude compaction banner; Codex compaction detection is not yet implemented), and rate-limited agents are skipped. Queued autoprompts are re-checked at delivery time: the watchdog drops a prompt when it observes completion, a compaction banner, a session change, or a reading above all its active thresholds. It also drops prompts whose configuration has been removed. A draft or dialog defers delivery. The delivered message uses the current template and latest reported percentage.
  - Crossings are coalesced per observed sample: if remaining context drops across multiple thresholds between two samples (e.g. from `45%` to `18%`), one prompt is sent with the current remaining percentage and all crossed thresholds are marked fired.
  - If context recovers strictly above a previously fired threshold (e.g. after compaction), that threshold is re-armed. A change of reported session ID also resets all fired thresholds.
  - Fired thresholds and session ID are persisted in `meta.transient.json` (`autoprompt_fired`, `autoprompt_session_id`) for regular agents and in `~/.itsybitsy/coordinator-autoprompt.json` for `@system`, so pausing/resuming an agent, restarting `ib watch`, or running concurrent dashboards does not re-send already-fired prompts.
- **Inheritance and layers**: Both fields inherit across `inherits:` chains and resolve across layers with the same precedence as `model` and `effort` (`<type>.md` > `_non_coordinator.md` > `_all.md`; coordinators skip `_non_coordinator.md`). An empty value inherits from the parent/layer. Both `autoprompt` and `autothreshold` must resolve to non-empty values for autoprompting to activate.
- **Claude** reads the remaining percentage from the session's statusline JSON. Agents launched before `ib hooks statusline` was installed need a new spawn.
- **Codex, Fugu, and LM Studio** use the percentage Codex displays in the footer. The launch configuration includes Codex's `context-remaining` status-line item for all three providers. The native shortcuts and queued-message footers can also report a percentage. A hidden gauge pauses threshold detection and delivery.
- **Antigravity** needs a custom status line that renders `<model> | Context: N%`, where `N` is the rounded **used** percentage from `context_window.used_percentage`. For example, `Context: 79%` leaves 21%. Display `-%` for a missing reading. A native-only footer supplies no percentage. After compaction the gauge can retain the previous value until the next model turn. An idle composer can therefore receive a prompt based on the pre-compaction percentage. Delivery requires the Stop hook to report waiting and the pane to show an empty, idle composer. [Antigravity status line configuration](https://antigravity.google/docs/cli/commands/statusline/)
- Restart an older watchdog to pick up threshold monitoring. When the CLI has no current reading the watchdog waits for one.
- **Validation & inspection**: `ib watch` validates `autoprompt` and `autothreshold` at startup. `ib show-type <name>` displays both fields declared on `<name>` and its `inherits:` chain (it does not merge layer-only files `_all.md` or `_non_coordinator.md`).

## Backward compatibility with older `ib` binaries

Older `ib` binaries that predate `inherits:` and `repos:` simply ignore unknown frontmatter keys — the child file is read standalone (missing any fields the parent would have contributed). The type still loads, just without the merged values. This is a graceful downgrade rather than a hard failure. If you rely on inheritance or repo restriction, make sure your installed `ib` binary is a build that supports them.
