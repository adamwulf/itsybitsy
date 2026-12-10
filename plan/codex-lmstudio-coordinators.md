# Codex and LM Studio coordinators

Support `codex:<model>` and `lmstudio:<model-id>` in the `model` frontmatter of `repo-coordinator.md` and `system-coordinator.md`. Keep `claude:opus` as the fallback. The repo coordinator runs in the shared main checkout, and `@system` runs from the itsybitsy home. Telegram is the remote interface in scope.

LM Studio uses the Codex CLI. Reuse the existing model selection, provider arguments, and context-window lookup for both coordinator roles. The saved session must identify the backend and exact model that launched it, including the resolved model ID when LM Studio preferences contain several IDs.[^1][^2]

## 1. Repo coordinator in the shared checkout

1. **Add a coordinator launch path.** Keep the existing one-per-repo registration, repo-root working directory, agent directory, and tmux layout. Reuse the Codex start and resume builders with the checkout and runtime directory supplied separately. Register hooks through launch arguments and keep generated files in the coordinator runtime directory. Run hook preflight from the shared checkout against the proposed runtime configuration. Complete preflight before launching tmux or tearing down an existing coordinator during reset. The existing launcher and hook resolver assume a linked worktree.[^3][^4]
2. **Bind the session to the coordinator.** Reuse the shared-checkout process-ancestry check with the recorded Codex process and its start time. Apply that identity to both hook calls and `ib` commands, including commands issued from a repo subdirectory. Verify that a human shell in the same checkout retains human identity and that failed or ambiguous agent verification is denied. Preserve child ownership, `@coordinator` routing, and the existing `ib merge` destination in the main checkout.[^5][^6]
3. **Apply coordinator permissions from the first tool call.** Use the coordinator's permission floor and type layers. Allow the intended repo reads and authorized `ib` lifecycle commands. Deny direct edits, including native patch tools, and apply the existing coordinator shell restrictions to Codex shell calls. Use coordinator-local policy for any dynamic grants. The ordinary Codex permission loader adds regular-agent defaults and reads `.claude/settings.local.json` from the checkout, so it needs a distinct coordinator policy path.[^7][^8]
4. **Support the full repo lifecycle.** Update the guards for creation, resume, and rehire to admit the supported coordinator modes. Preserve the distinction between resetting a coordinator with `R` or `ib resume` and restoring an archived session with `ib rehire`. Use the saved Codex session and model for rehire. Apply the existing sandbox policy to the shared checkout and verify that permitted operations such as spawning and merging still work within it.[^3]

## 2. System coordinator

1. **Select the backend before changing live state.** Resolve the system type and model first. Reuse the existing tmux session, launch ownership, and refcount behavior with CLI-specific commands and readiness checks. Keep a system-scoped Codex session record for resume and bounce. Resume a known session for the selected backend, and create a fresh one when switching backends or requesting a reset. Handle launch and resume failures so a shell left in tmux never counts as a ready coordinator. The current launcher scans and resumes Claude transcripts.[^9]
2. **Give Codex hooks an explicit `@system` context.** `@system` has a separate hook policy rooted in the itsybitsy home. Bind Codex hooks and `ib` invocations to the verified system launch or pane, and inject the system role and bounce notice on session start. Reuse the system permission floor for allowed `ib` operations, including Telegram replies. Validate restricted filesystem and tool access with the actual Codex configuration and verify that cross-repo `ib` commands still work. Check how both coordinator prompts tell Codex to follow up on workers and document the available check-in mechanism.[^10][^11]
3. **Make state and delivery follow the active CLI.** Use Codex readiness, state, and context handling for the system pane. Update the dashboard and system outbox to use the running session's backend. Check startup, busy and idle transitions, failed launches, and queued delivery. Verify that Telegram, local `ib send @system`, and peer delivery keep their existing addressing and can reach the ready pane.[^9][^12]

## 3. Telegram

Keep the bot poller and outbound queue in `ib watch`. Incoming messages already arrive as wrapped text and carry a hint to reply with `ib tgsend`. Route that text to the ready system pane and preserve system-only reply, reaction, and file permissions for agents. `/restart` and `/respawn` should use the backend-aware coordinator lifecycle and acknowledge only after the new session is ready.[^8][^13][^14]

Dispatch `/context`, `/clear`, and `/compact` according to the active backend. Use the Codex context reading for `/context` when available. Define and test the Codex actions for clear and compact before enabling them. Return a Telegram status message when an action is unavailable. Run the Claude weekly-limit check only for Claude. Treat Codex typing indications as follow-up polish after text delivery and restart work.[^13]

## Verification

Run the implementation through `codex:` and `lmstudio:` for both roles, with Claude as a regression case.

| Area | Acceptance checks |
| --- | --- |
| General agent functionality | Repo coordinator launches from the main checkout, reads current files, owns its children, and merges through `ib` into the existing target. Spawn, reset, resume, rehire, and shutdown retain their documented semantics. A missing CLI, unavailable LM Studio model, or failed preflight produces an actionable error and cleans up any failed launch. |
| Hooks | Fresh and resumed sessions receive the correct role. Hook preflight exercises the real dispatch paths. Check allowed reads and lifecycle commands, denied direct writes, coordinator identity from subdirectories, and isolation from human sessions sharing the checkout. Check that only `@system` can use the agent-side Telegram commands. |
| Watchdog and delivery | Check repo coordinator state and child notifications, and system readiness, restart, bounce, and outbox draining. Verify that a Telegram message sent while the coordinator is busy reaches the right session, that `ib tgsend`, `ib tgreact`, and `ib tgsendfile` work from `@system`, and that offline recovery works. |
| `ib watch` | Exercise repo and system coordinator panes, model and state display, keyboard input, and restart. Verify the Codex pane accepts multiline Telegram input and that the active session's backend controls Telegram slash handling. |

Use the isolated CLI fixtures and a fake Telegram API for repeatable integration coverage. Run `bun test` and `bunx tsc --noEmit`. If implementation changes a CLI entry point, rebuild `ib` and verify `ib list-types`. Finish with a live smoke test of each backend, including a Telegram round trip and restart for `@system`, plus worker spawn and merge in a disposable repository for the repo coordinator. Update the relevant spec and agent-type docs with the supported model selectors and lifecycle behavior.

[^1]: [LM Studio model resolution and provider configuration](../SPEC.md:3491-3499)
[^2]: [Codex launch arguments and LM Studio overrides](../src/codex-config.ts:buildCodexLaunchArgs)
[^3]: [Repo coordinator creation and the Codex coordinator guard](../src/ib-commands.ts:newAgent)
[^4]: [Codex hook context and linked worktree resolution](../src/hooks/agent-context.ts:resolveAgentContext)
[^5]: [Shared-checkout process identity verification](../src/no-worktree-caller.ts:resolveNoWorktreeCaller)
[^6]: [Repo coordinator merge behavior](../src/ib-commands.ts:pullBeforeMerge)
[^7]: [Codex tool and permission policy loading](../src/hooks/codex-pre-tool-use.ts:loadCodexEffectivePermissions)
[^8]: [Agent-side authorization for lifecycle and Telegram commands](../src/hooks/agent-path.ts:checkIbCommandAccess)
[^9]: [System coordinator launch, resume, and readiness](../src/coordinator.ts:ensureSystemCoordinatorImpl)
[^10]: [System coordinator path policy](../src/hooks/paths-table.ts:buildSystemHookPolicy)
[^11]: [System pane caller verification](../src/peers/remote-start-caller.ts:isLocalSystemPaneCaller)
[^12]: [System coordinator tmux delivery and outbox](../src/index.ts:sendToSystemCoordinator)
[^13]: [Telegram inbound dispatch, commands, and notices](../src/channels/dispatcher.ts:TelegramDispatcher)
[^14]: [Telegram outbound queue](../src/channels/outbox.ts:TelegramOutbox)
