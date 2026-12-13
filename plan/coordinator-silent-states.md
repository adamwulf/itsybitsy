# Why the system coordinator goes silent, and what `ib watch` misses

Research for Adam, 2026-12-13. No code changes: this is a map of states plus a suggested order of work.

## Short answer

`ib watch` only knows four things about the system coordinator (`classifyCoordinatorState()`, SPEC §12.1.6):

1. the `ib-coordinator` tmux session is gone → `stopped`
2. "Compacting conversation" near the tail → `compacting`
3. a usage-limit banner near the tail → `rate_limited`
4. anything else → `running` (shown as `waiting` once the Stop hook has fired)

So every state where the pane still exists but the CLI can't answer reads as **running** or **waiting**. Nobody is told, nothing restarts it, and Telegram messages queue silently in the outbox because delivery waits for an idle composer that never comes. The Telegram "The coordinator is offline. Start it? (y/n)" prompt only fires when the tmux session is missing.

The biggest gaps, in rough order of likelihood:

- **Claude exited but the pane survives.** The Claude coordinator is started by typing the `claude` command into a `bash` pane (`ensureSystemCoordinatorImpl`, `command = ["bash"]`). At launch, a resume that falls back to `bash` is caught and retried once as a fresh launch. After that, nothing checks: if Claude crashes, is killed, or exits after a logout, the poll (`captureTmuxOutput` on the session, not the bound pane) sees a shell and classifies it as `running`. The dashboard's pane view, which does check the recorded foreground command, just comes back empty, and outbox delivery waits for a composer that never appears.
- **Logged out / login expired / keychain locked.** "Not logged in · Please run /login", "Login expired", 401s, "Couldn't save your login". Not detected at all. `claudeLoginCodePrompt()` only keeps autoprompts away from an open `/login` dialog.
- **A turn that died on an API error looks like `waiting`.** `StopFailure` and `Interrupt` run the same hook as `Stop` (`writeCoordinatorFiles`), so the `error` field (`authentication_failed`, `rate_limit`, `billing_error`, `server_error`, ...) is thrown away. API-error, safeguard and permission-prompt banners are only written to `watch.log` (`logCoordinatorPaneConditions`).
- **Remote Control disconnected or archived.** The top-bar light (`remote-control-light.ts`) compares config with the last launch's settings file. It never checks whether the session is actually connected to claude.ai.
- **Usage-limit states that need a key press.** `rate_limited` is display-only for the system coordinator (no per-agent watchdog, so no nudge). Claude Code now waits out limits by itself, but stops for input when it slept past the reset ("Your usage limit has reset", needs Enter), after 3 automatic continues, or when the reset is more than 24 h away (the `/rate-limit-options` menu). It also never auto-waits in a Remote Control session.
- **Hung or zombie process.** Long MCP tool calls (Claude's stdio MCP timeout is about 28 hours), a reported Claude zombie after about 3 hours idle (renders, ignores keys, no sockets), a Codex runtime that parks forever. No stall detection exists.

## What today's evidence shows

I can't see the CI laptop, only its Remote Control history.

- The CI laptop's Remote Control session (`allume-ci-machine`) last answered at 2026-12-12 07:29Z (1:29am Chicago). Adam asked it to pull and bounce. It pulled `0bcd48a9` (Telegram typing, coordinator turn status, Codex interrupts; 35 files), ran `ib bounce`, and the session ended with `worker_shutting_down: host_exit`, then was archived.
- An earlier bounce the same night (06:47Z) came back into the same Remote Control session. This one did not, and no new Remote Control session from the CI laptop has appeared since.
- So since that bounce, the coordinator is either not running Claude at all (bash prompt in the pane, or a failed resume), or running without a working Remote Control link. Both read as `running`/`waiting` in `ib watch`.

Quickest check on the CI laptop:

```sh
tmux capture-pane -t ib-coordinator -p | tail -40
tmux list-panes -t ib-coordinator -F '#{pane_pid} #{pane_current_command} #{pane_dead}'
grep -E '\[coordinator\]|\[bounce.sh\]|system: ' ~/.itsybitsy/watch.log | tail -40
claude auth status --text   # run as the same user, from inside the tmux session
```

If `pane_current_command` is `bash`/`zsh`, Claude exited. If the pane shows `Not logged in`, `Login expired` or a 401, it's auth. If it shows `Remote Control disconnected` or nothing about Remote Control, it's the link.

## How `ib watch` watches the coordinator today

- Launch: `ensureSystemCoordinator()` runs at `ib watch` startup, from `ib respawn @system`, and from the Telegram "start it?" yes. Claude: `tmux new-session ... bash`, then `send-keys` the `claude` command (with `--remote-control <name>` when `system-coordinator.md` sets `remoteControl: true`). Codex/LM Studio: a verified launch pane with `remain-on-exit`.
- Ready check: `waitForCoordinatorReady()` polls 15 s for startup markers or an idle composer, auto-accepting trust, external-import and new-MCP prompts on the way.
- Poll (about every 2 s, `pollSystemCoordinator()`): one capture → state; edge-logs permission prompt / safeguard / API error to `watch.log`; keeps auto-accepting startup prompts; queues context autoprompts when ready.
- Turn state: hooks write `~/.itsybitsy/system-coordinator-state.json` (`running` on UserPromptSubmit, `waiting` on Stop/Interrupt/StopFailure).
- Permissions: `PermissionRequest` is denied by hook; `AskUserQuestion`, plan mode and most file/web tools are denied. So permission dialogs should not block it.
- No per-agent watchdog: no nudges, no API-error retries, no rate-limit nudges, no auto-restart (SPEC §12.1.6). Restart is manual: `R` in the dashboard, `/restart` or `/respawn`, Telegram, or a bounce.
- Around it: `bounce.sh` relaunches a crashed `ib watch` and records exits (§8.14); `system-events.ts` logs sleep, wake, lock, logout and keychain lock to `watch.log` (§8.15); the Telegram client reconnects after a wake. These are logged, not acted on.

## State map

Handled = detected and recovered or surfaced. Partial = detected or prevented in some cases, but not surfaced or recovered. Not handled = reads as running/waiting.

### Process and terminal

| State | CLI | How it shows | Itsy Bitsy |
|---|---|---|---|
| tmux session gone (killed, server died, reboot) | both | `tmux has-session` fails | Handled: `stopped`, dashboard restart, Telegram offline prompt. No auto-restart. |
| CLI exited or crashed, pane still at shell | Claude | `pane_current_command` is the shell | Partial at launch (failed resume retried fresh once); **not handled** after that (reads `running`) |
| CLI exited, Codex pane kept by `remain-on-exit` | Codex | `pane_dead` = 1 | Partial: verified-pane check fails, shows `stopped` |
| Suspended by job control (Ctrl+Z, SIGTTIN from an MCP child) | both, reported for Codex | `ps` stat `T`, "suspended (tty input)" | **Not handled** |
| Zombie after long idle (renders, ignores keys, no sockets) | Claude, reported | no transcript growth, 0 TCP sockets | **Not handled** |
| Runtime parked forever | Codex, reported | no output, threads waiting | **Not handled** |
| `ib watch` itself crashed | n/a | exit status in `watch.log` | Handled by `bounce.sh` |
| Bounce whose resume didn't come back | Claude | no ready marker in 15 s; diagnostic dump | Partial: logged and dumped, nobody told |

### Authentication

| State | CLI | How it shows | Itsy Bitsy |
|---|---|---|---|
| Not logged in / login expired / token revoked / 401 | Claude | "Not logged in · Please run /login", "Login expired", "OAuth token revoked", StopFailure `authentication_failed` | **Not handled** (Stop record says `waiting`) |
| Login expires in 3 days warning | Claude | "Your login expires in 3 days" | **Not handled** (early warning wasted) |
| macOS keychain locked or unreachable (GUI logout, SSH-started tmux, after reboot) | Claude | "Not logged in", "Couldn't save your login", Notification `auth_storage_failure` | Partial: keychain lock is logged by `system-events.ts`, nothing acts on it |
| Login refresh blocked (another process refreshing, disk full) | Claude | "Could not refresh your login..." | **Not handled** |
| Account on hold, org disabled, billing | Claude | StopFailure `account_on_hold` / `billing_error` | **Not handled** |
| Refresh token already used or revoked | Codex | "Your access token could not be refreshed..." | **Not handled** |
| Keyring credential store unavailable | Codex | login fails headless | **Not handled** |

### Usage limits and API errors

| State | CLI | How it shows | Itsy Bitsy |
|---|---|---|---|
| Usage limit banner | Claude | "You've hit your ... limit · resets ..." | Partial: shows `rate_limited`, no nudge for the system coordinator |
| Auto-waiting for the reset | Claude | "Continuing automatically at ..." | Partial: shows `rate_limited`, fine |
| Slept past the reset, needs Enter | Claude | "Your usage limit has reset" | **Not handled** |
| Gave up after 3 automatic continues | Claude | "Automatic continue stopped..." | **Not handled** |
| `/rate-limit-options` menu blocking the pane | Claude | menu; weekly reset > 24 h; Remote Control sessions | **Not handled** |
| Usage-credits consent prompt | Claude | consent dialog, expires after 5 min | **Not handled** |
| Usage limit | Codex | "You've hit your usage limit ... try again in ..." | Partial: `isRateLimited` may match; no nudge |
| 529 overloaded / 5xx after retries give up | Claude | "Repeated 529 Overloaded", StopFailure `server_error` | Partial: logged to `watch.log` only |
| Retry loop in progress | Claude | "Retrying in Ns · attempt x/y" | Not handled, but it recovers by itself |
| Stream disconnected after retries | Codex | "stream disconnected before completion" | **Not handled** |
| Model safeguard / usage policy refusal | Claude | safeguard banner | Partial: logged only |

### Dialogs and stuck input

| State | CLI | How it shows | Itsy Bitsy |
|---|---|---|---|
| Workspace trust, external imports, new MCP servers | Claude | "Enter to confirm" dialogs | Handled: auto-accepted at launch and on every poll |
| Tool permission dialog | Claude | "Do you want to ...?" | Handled by the deny hook; logged if one still appears |
| AskUserQuestion, plan mode | Claude | dialogs | Handled: denied by hooks |
| Other startup screens (terms/policy update, onboarding, "use this API key?", account switch on resume, "Enable Remote Control? (y/n)") | Claude | dialog footer | **Not handled** (and `"enter to confirm"` matching is case-insensitive already, good) |
| Codex trust / approval / model-migration / update prompts | Codex | menus | Partial: folder trust is read; others not |
| Text typed but Enter swallowed (bracketed paste) | both | draft sits in the composer | Partial: `hasClaudeDraft` stops autoprompts, but the outbox then waits forever and nobody is told |
| Modal modes eating keys (vim normal, Ctrl+R search, rewind menu, `/resume` picker, `$EDITOR`) | Claude | no composer | **Not handled** |

### Context

| State | CLI | How it shows | Itsy Bitsy |
|---|---|---|---|
| Compacting | Claude | "Compacting conversation" | Handled (`compacting`) |
| Context limit reached / auto-compaction failed | Claude | "Context limit reached · /compact or /clear", "Prompt is too long", StopFailure `invalid_request` | **Not handled** (context autoprompts help prevent it) |
| Context full | Codex | "Codex ran out of room in the model's context window" | **Not handled** |

### Hung work

| State | CLI | How it shows | Itsy Bitsy |
|---|---|---|---|
| Long Bash command | both | spinner; Claude caps at 2 to 10 min | Not handled, bounded |
| Interactive command waiting on stdin | both | tool spinner, no output | **Not handled** |
| Stuck stdio MCP tool call | Claude | spinner for up to about 28 h | **Not handled** |
| MCP connection timed out across sleep | Claude | "connection timed out. Your computer went to sleep..." | **Not handled** |
| Slow or looping hooks (UserPromptSubmit blocks up to 30 s, others 600 s) | both | silence | Not handled; our own hooks are fast |

### Network, sleep and machine session

| State | CLI | How it shows | Itsy Bitsy |
|---|---|---|---|
| Network down, DNS, proxy | both | "Unable to connect to API" | Partial: Telegram reconnects; coordinator error only logged |
| Sleep mid-request | Claude | "Your computer went to sleep before a response was produced" (turn ends idle) | **Not handled** (message is lost; nothing resends) |
| Screen lock / display sleep | both | keeps running; keychain may auto-lock | Partial: logged |
| macOS GUI logout | both | Aqua session torn down, keychain locked | Partial: logged. Untested which processes survive on the CI laptop |
| Reboot / power loss | both | tmux gone | Partial: `stopped` once `ib watch` runs again; nothing starts `ib watch` at login |

### Remote Control (Claude)

| State | How it shows | Itsy Bitsy |
|---|---|---|
| Configured but launched without it | light yellow | Handled (light) |
| Disconnected (network; gives up after about 30 min of failed heartbeats) | footer "Remote Control disconnected" | **Not handled** |
| Ended or archived from another device, or archived after a host exit | "This session was ended or archived..." | **Not handled** |
| Cleaned up on the server while the machine was offline | "N sessions ended while this machine was offline" | **Not handled** |
| Policy unverifiable at startup (offline) → stays off until `/remote-control` | startup message | **Not handled** |

## Suggested order of work

1. **Pane liveness.** Read `#{pane_current_command}` / `#{pane_dead}` and the Claude pid with each poll. Shell in the pane means the CLI is gone: classify `stopped` (or a new `exited`), so the existing restart and Telegram offline prompt kick in. Consider auto-resume with a backoff and a cap.
2. **Keep the StopFailure reason.** Give `StopFailure` its own hook command that writes `{state: "failed", error, message}` to `system-coordinator-state.json` instead of `waiting`. Map `authentication_failed` → `auth`, `rate_limit` → `rate_limited`, `billing_error`/`account_on_hold` → needs a human, `server_error` → retry with backoff (the regular agents' API-error handler already has one).
3. **An `auth` state.** Pane strings ("Not logged in", "Please run /login", "Login expired", "OAuth token revoked", "Couldn't save your login", "Your login expires in"), plus the Notification hook's `auth_storage_failure`. Tell Adam on Telegram, since the coordinator can't. For the CI laptop, consider `claude setup-token` (`CLAUDE_CODE_OAUTH_TOKEN`) so auth doesn't depend on the login keychain, if that still allows Remote Control (docs say a setup-token login may be refused for Remote Control, so test it).
4. **Telegram when the coordinator can't answer.** Today the offline prompt needs a missing session. Add: if a Telegram message has waited in the system outbox more than N minutes, reply with the coordinator's state ("logged out", "at usage limit until 3:45pm", "stuck at a dialog") and offer restart.
5. **Usage-limit key presses.** Send one Enter for "Your usage limit has reset"; detect the `/rate-limit-options` menu and pick "wait"; after the reset time (from the banner or the status line's `rate_limits.resets_at`) nudge once.
6. **Stall detection.** No transcript growth and no hook event for N minutes while the pane shows a spinner → log, capture, and tell Adam. Optionally check the process's open sockets for the zombie case.
7. **Remote Control health.** Scrape the footer for "Remote Control disconnected" and the archived/cleaned-up messages; turn the light red and offer `/remote-control`. Optionally confirm the session is listed server-side after each launch or bounce.
8. **Codex specifics.** `ps` stat `T` (SIGTTIN), "refresh token was already used", "ran out of room", "stream disconnected", and the rollout `token_count.rate_limits` for limit times.
9. **Login-time start.** A LaunchAgent that runs `bounce.sh` in the GUI session after a reboot, so tmux and the keychain share a security session.

Cheap extra signals worth wiring up along the way: the Notification hook (`permission_prompt`, `idle_prompt`, `auth_storage_failure`, `quota_auto_resume_*`), the Claude status-line JSON (`rate_limits`, `context_window`), `claude auth status --text`, and the pane title glyph.

## Sources

- Claude Code errors and recovery: https://code.claude.com/docs/en/errors
- Hooks (StopFailure, Notification, PermissionRequest, SessionEnd): https://code.claude.com/docs/en/hooks
- Authentication, long-lived tokens: https://code.claude.com/docs/en/authentication
- Usage-limit waiting: https://code.claude.com/docs/en/interactive-mode#wait-for-a-usage-limit-to-reset
- Status line JSON: https://code.claude.com/docs/en/statusline
- Remote Control limits and troubleshooting: https://code.claude.com/docs/en/remote-control
- Keychain and SSH/tmux auth: https://code.claude.com/docs/en/troubleshoot-install , https://github.com/anthropics/claude-code/issues/76545 (reported)
- Zombie after idle: https://github.com/anthropics/claude-code/issues/25874 (reported)
- Enter swallowed by bracketed paste: https://github.com/anthropics/claude-code/issues/52812 (reported)
- Codex auth: https://developers.openai.com/codex/auth
- Codex hooks: https://developers.openai.com/codex/hooks
- Codex config (retries, timeouts, notices): https://developers.openai.com/codex/config-reference
- Codex approvals: https://developers.openai.com/codex/agent-approvals-security
- Codex SIGTTIN suspend: https://github.com/openai/codex/issues/18656 (reported)
- Codex runtime hang: https://github.com/openai/codex/issues/14470 (reported)
- Codex usage limit text: https://github.com/openai/codex/issues/2669 (reported)

The macOS GUI-logout behaviour (what survives, keychain lock) is inferred from general macOS behaviour, not from these docs, and should be tested on the CI laptop.
