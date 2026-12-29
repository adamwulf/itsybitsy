---
description: Use Bun instead of Node.js, npm, pnpm, or vite.
globs: "*.ts, *.tsx, *.html, *.css, *.js, *.jsx, package.json"
alwaysApply: false
---

Default to using Bun instead of Node.js.

- `bun <file>` instead of `node <file>` or `ts-node <file>`
- `bun test` instead of `jest` or `vitest`
- `bun build <file>` instead of `webpack` or `esbuild`
- `bun install` / `bun run <script>` / `bunx <package>` instead of npm/yarn/pnpm/npx equivalents
- Bun auto-loads `.env` — don't use dotenv

## APIs

- `Bun.serve()` for HTTP/WebSockets/HTTPS/routes (not `express`)
- `bun:sqlite` for SQLite (not `better-sqlite3`)
- `Bun.redis` for Redis (not `ioredis`)
- `Bun.sql` for Postgres (not `pg` / `postgres.js`)
- `WebSocket` is built-in (not `ws`)
- Prefer `Bun.file` over `node:fs` readFile/writeFile
- ``Bun.$`ls` `` instead of execa

For Bun API docs: `node_modules/bun-types/docs/**.mdx`.

## Testing

```ts
import { test, expect } from "bun:test";

test("hello world", () => {
  expect(1).toBe(1);
});
```

The test preload points `userHome()` at a temporary directory, so no test reads or writes your real `~/.itsybitsy`. To give a test its own home, use `setUserHome` / `resetUserHome` (`src/home.ts`); don't assign `process.env.HOME`. A subprocess doesn't see either: pass it `HOME` and `IB_WATCH_LOG_PATH` in its `env`.

`bun run test` runs `bun test --parallel`: worker processes run the files side by side, each file in a fresh global with its own temporary home. Files share no memory, but they share the machine, so use `mkdtemp` paths, never fixed names, ports or tmux sockets. On a loaded machine any step can be late: a test that moves a fake clock must not assume the code under test has already read it because a sleep ended or a file appeared. `test-preload.ts` uses only static imports, because under `--parallel` Bun does not wait for a preload's top-level `await`.

To run the CLI from a test, use `runIsolatedCli` or `createCliFixture` from `src/test-cli-runner.ts`, never a direct `Bun.spawn` of an entry point. A direct launch from a sandboxed agent's worktree identifies that real agent and queues the command for its real watchdog; a temporary HOME does not stop it. Name the handlers a test expects (`actions: { newAgent: "record" }`) and assert what they received, not a downstream failure. `runInertEntryPoint` runs a real entry point, for commands that cannot mutate anything.

## Frontend

Use HTML imports with `Bun.serve()` (not vite). HTML files can import `.tsx`/`.jsx`/`.js` directly — Bun's bundler transpiles + bundles. `<link>` tags to stylesheets are bundled by Bun's CSS bundler.

```ts
import index from "./index.html"

Bun.serve({
  routes: { "/": index, "/api/users/:id": { GET: (req) => Response.json({ id: req.params.id }) } },
  development: { hmr: true, console: true },
})
```

Run with `bun --hot ./index.ts`.

## Building the `ib` binary

```sh
bun build --compile --minify --sourcemap --bytecode --format=esm --no-compile-autoload-dotenv --no-compile-autoload-bunfig index.ts --outfile ib
```

Produces a single `ib` binary with no runtime dependencies. Install to PATH (`sudo cp ib /usr/local/bin/ib`) or add the project dir to PATH. Hook commands like `ib hooks main-path` reference the binary by its installed name.

`--bytecode` embeds precompiled bytecode, so `ib` does not parse its bundle at
every start, a cost that every hook call, statusline run and `ib` command pays
(measured 2026-10-12: `ib --version` 35.6 → 18.4 ms CPU, `ib list-types`
41.5 → 23.8 ms, `ib hooks inject-timestamp` 41.7 → 23.7 ms; binary 61 → 71 MB).
`--format=esm` must stay with it: `--bytecode` alone makes the bundle CommonJS,
which runs in sloppy mode (a write to a frozen object is silently ignored
instead of throwing), while `bun test` runs the source as strict-mode ESM.

The two `--no-compile-autoload-*` flags are required, not cosmetic. By default a
compiled Bun binary scans the ancestors of its working directory at startup for
`.env` and `bunfig.toml`. Inside a sandboxed agent those directories are
unreadable (`file-read-data` denied on `/Users`, `/Users/<you>`, ...), and Bun
then starts with an EMPTY environment: `process.env` has 0 entries, `PATH` is
gone, and `ib new-agent` fails with `Executable not found in $PATH: "tmux"`.
Measured under a real agent profile: default build → 0 env vars, `tmux` not
found; with the flags → all vars, `tmux` found. The flags also stop a `.env` in
an agent's worktree from changing `ib`'s environment. `src/build-flags.test.ts`
keeps this command, `package.json`, `build.sh` and
`docs/telegram-sanity-check.md` in step, and fails if any of them loses
`--bytecode` or `--format=esm`.

`bun run build` runs exactly this command — keep the two identical. The root
`index.ts` is the authoritative entry point; it re-exports `src/index.ts` and
carries its own `import.meta.main`-guarded `main()` call. Both files dispatch as
entry points and both stay inert when imported, so building from either works,
but they must be kept that way: an `import.meta.main` guard on only one of them
produces a binary that starts up and silently dispatches nothing. `bun test` will
not catch that on its own — see the "CLI entry points" tests in
`src/index.test.ts`, which exist because a green suite once hid a dead binary.
After any change to either entry point, rebuild and confirm `ib list-types`
prints a table.

## Specifications

- **SPEC.md** is the authoritative behavioral spec. Read it before changing agent lifecycle, hooks, or orchestration behavior. It documents intentional divergences from the bash reference implementation.
- **SPEC-CODEX-MODEL.md** is the design source-of-truth for codex CLI support (`<cli>:<model>` selector, codex hook architecture, spawn/resume paths). SPEC.md §18 carries a summary.
- **docs/implementation-notes.md** is a field guide for finding code: what lives where, non-obvious wiring, and module-level pointers that complement the spec.

## Code Quality

After any code change, run:
1. `bun run test` — all tests must pass (`bun test --parallel`)
2. `bunx tsc --noEmit` — zero TypeScript errors
3. `bunx tsc --noEmit -p src/usage/web/tsconfig.json` — browser client typecheck

## Cross-Cutting Review Checklist

Every change must be evaluated from these four perspectives before it's done. A change that looks local often has implications in one of these — explicitly confirm each, even if only to note "not affected":

1. **General agent functionality** — what an agent can do, how it's spawned, meta.json shape, lifecycle.
2. **Hooks** — agent-session hooks (agent-path, agent-status, permission-denied, intercept-task, session-start) or primary-Claude hooks (main-path, inject-status). New paths, tool categories, and agent metadata usually require hook updates.
3. **Watchdog** — state detection, nudge timing, rate-limit recovery, background monitoring.
4. **`ib watch` / dashboard** — what the TUI displays, modes, focus/input handling, layout.

## Manager / coordinator agent workflow

When a manager spawns sub-agents, the manager's job is to **review and integrate**, not re-implement:

- Work is correct → merge with `ib merge <id> --force`
- Work has fixable issues → send feedback with `ib send <id> "..."` and let the agent fix it
- Work is unsalvageable or no longer needed → retire with `ib retire <id> --force`

Trust the sub-agent's output, review it, and act accordingly. Never duplicate a sub-agent's work by re-implementing it directly.

## Codebase orientation

The interesting modules and their entry points:

| Area | Module(s) |
|---|---|
| Runtime names and migration | `src/runtime-names.ts`, `scripts/update-repos.sh` |
| Message-delivery queue | `src/outbox.ts`, `src/watchdog.ts` |
| State detection | `src/agents.ts` (`detectAgentStates`, `writeAgentState`), `src/parse-state.ts` (legacy) |
| Hooks | `src/hooks/` (path-isolation access table: `src/hooks/paths-table.ts`) |
| Agent types | `src/agent-types.ts`, `docs/agent-types/*.md` (embedded); the two coordinator type names are constants in `src/coordinator-type-names.ts` |
| Codex CLI | `src/codex-spawn.ts`, `src/codex-config.ts`, `src/hooks/codex-*.ts` |
| Antigravity CLI (`agy`) | `src/agy-spawn.ts`, `src/agy-config.ts`, `src/agy-version.ts`, `src/hooks/agy-*.ts` |
| Mutations | `src/ib-commands.ts`, `src/agent-lifecycle.ts` |
| Sandboxed spawn (watchdog broker) | `src/spawn-broker.ts`, `src/sandbox-detect.ts`, `runPerAgentWatchdog` in `src/watchdog.ts` (SPEC-SANDBOX.md §4C.6) |
| Sandboxed lifecycle commands (same broker) | `src/lifecycle-broker.ts` (SPEC-SANDBOX.md §4C.7) |
| Sandboxed `ib ask` (same broker) | `src/ask-broker.ts` (SPEC-SANDBOX.md §4C.8) |
| Sandboxed `ib send` (same broker) | `src/send-broker.ts`, target resolution in `src/resolve-target.ts` (SPEC-SANDBOX.md §4C.9) |
| Remote terminals over the peer link | `src/peers/terminal-{frame,host,relay,window}.ts`, `src/peers/attach-command.ts` (SPEC.md §20.4 "Remote terminal") |
| Scheduled tasks | `src/scheduled-tasks.ts` (store), `src/scheduler.ts` (tick, started at the end of `startDashboard`), `autoRetireIfRequested` in `src/watchdog.ts`, `src/tui/scheduled-dialog.ts` (SPEC.md §21) |
| TUI | `src/tui/dashboard.ts`, `src/tui/split-pane.ts`, `src/tui/widths.ts`, `src/tmux-poller.ts` |
| Config | `src/config.ts` (user-wide; per-agent permissions live in agent-type `.md` files) |
| Per-repo merge base branch (instead of a hardcoded `main`) | `src/merge-base.ts` (SPEC.md §3.8) |
| Validation | `src/validation.ts` (shell-injection allowlists) |
| Debug / orphans | `src/state-command.ts` (`ib state`, `ib state --cleanup`) |
| Ghostty integration | `src/ghostty.ts` |

For module-level detail see `docs/implementation-notes.md`. For behavioral spec see SPEC.md.
