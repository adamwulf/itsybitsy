# Plan: one implementation for local and remote agents

Status: plan, 2026-11-26. The analysis behind it is [local-remote-agent-sharing.md](local-remote-agent-sharing.md). Section references below ("inventory item N") point there.

## Goal

Remote agents behave the same as local agents wherever the data can cross the peer link. They get there by sharing the local implementation, not by porting features one at a time. Adam, 2026-11-26: "local agents are the gold standard, so if we can have remote behave the same, we should."

## Ground rules for every phase

- **Local behavior is the reference.** A refactor phase changes nothing a local user sees. Where a remote path differs from the local one, it is changed to match local, unless the difference comes from the network. These network differences stay:
  - transfer progress;
  - cancel-until-written and "waiting for <peer> to confirm";
  - the startup human-caller decision and its denial text;
  - the "Send as attachments to <machine>" dialog;
  - sanitizing peer text;
  - the remote marker (italic, dimmed while offline).
- **The type boundary stays.** No handler is ever given a local `Agent` for a remote row. Phase 6 moves the boundary from the selection into an agent handle; it does not remove it.
- **New wire fields are optional.** They go through `parseRemoteAgent`'s `optional()`, so a missing field reads as `null`, the same way `model` was added. An older peer then shows what it shows today. No other compatibility code.
- **New peer ops follow the existing op rules.** Re-check pairing before answering; apply the requester's startup caller decision; cap sizes; sanitize text at the boundary; set a timeout. Each one is documented in SPEC §20.4.
- **Out of scope:** the teams tree, the system dashboard, Telegram.
- **Every phase must pass the checks:**
  - `bun install` in a fresh worktree.
  - Full `bun test` (read the totals with `--reporter=junit --reporter-outfile=<dir>/junit.xml`; see Test notes).
  - `bunx tsc --noEmit` with zero errors.
  - Update SPEC.md, README.md and docs/implementation-notes.md for anything a user can see.
  - When a user-facing message changes, grep all of `src` for the old text.
  - Log lines say only what was observed, never an inferred cause.
  - The final report answers AGENTS.md's four-perspective checklist.
- **Commits:** keep the history as it happened. No squashing.

## Phases

| # | Phase | Kind | Needs | Runs alongside |
|---|---|---|---|---|
| 1 | Small shared helpers | refactor | — | — |
| 2 | One capture view and pane poller | refactor + pane parity | 1 | 3 |
| 3 | Row and info-panel parity | parity (wire fields) | 1 | 2 |
| 4 | One tree builder | refactor | 3 | 5, 7 |
| 5 | Shared send and answer flows | refactor | 2 | 4, 7 |
| 6 | Agent handle and action table | refactor | 4, 5 | — |
| 7 | Peer protocol helpers | refactor | 1 | 4, 5 |
| 8 | Right-pane modes on remote agents | parity (new ops) | 6, 7 | 9 |
| 9 | Live info-panel fields on remote agents | parity (new ops) | 6, 7 | 8 |
| 10 | Remaining actions on remote agents | parity (new ops) | 8, 9 | — |

Waves: 1 → (2 ∥ 3) → (4 ∥ 5 ∥ 7) → 6 → (8 ∥ 9) → 10.

### Phase 1: small shared helpers

**Change**
- Add one exported helper in `src/agent-cli.ts` returning `metadataCli(model) ?? "claude"`. Replace the six functions that make the same decision (inventory item 2): `isCodexAgent` and `isAgyAgent` in dashboard.ts, `RightPaneComponent.isRepoCoordinatorCodex` and `isRepoCoordinatorAgy`, and `classifyAgentCli` in agent-actions.ts and watchdog.ts. Callers that test for Codex keep using `isCodexBackedCli`.
- `formatAgentRow` and `formatCoordinatorRow` use `highlightRow`.
- Add one `sendToLocalAgent(agent, text, notices)` helper for the identical "stage attachments, `sendStagedMessage`, notice" blocks: the `inputField.onSubmit` and `repoCoordinatorInputField.onSubmit` blocks in the `DashboardComponent` constructor, and the single-target branch of `handleSend`.
- Fix `docs/implementation-notes.md`'s claim that the per-repo coordinator pane never trims chrome.

**Must stay the same:** everything a user sees. The CLI decision must match for every input: absent, bare (`sonnet`), qualified, and unparseable.

**Done when:** the six functions are gone, the checks pass, and there are no test changes beyond imports.

### Phase 2: one capture view and pane poller

**Change**
- Add `src/tui/capture-view.ts`. It holds a capture's raw text, its CLI, the chrome-slice and wrap caches, and the scroll offset. It exposes the body for (width, height, whether to trim chrome, optional error line), `statusLines(width)`, and the capture-size budget (`max(200, height + scrollBack + 10)`). All four panes render their normal path through it: local agent, system coordinator, per-repo coordinator section, and `RemotePane`. Each pane keeps its own placeholder states.
- The capture budget is computed once. Remote still applies `clampPaneLines`, which is a wire limit.
- Each local pane keeps its pinning. The per-repo coordinator stays bottom-pinned and trims trailing blank rows; the others stay top-pinned. This becomes an option of the view, not a copy.
- Scrolling holds the requested offset (needed when the capture arrives later) and clamps what is shown. Once a capture comes back shorter than it was asked for, history has run out, and the requested offset must stop growing. This holds for local and remote panes alike.
- Split polling out of `RemotePane` into a peer pane poller with `TmuxPoller`'s shape: target, lines, output and error callbacks, stale-result discard, unchanged-output skip. Keep its rules: at most one read per peer, the 2 s interval, pause while a dialog shows, and the 15 s deadline and keep rule of SPEC §20.4–20.5.

**Remote parity in this phase**
1. Asking for more history fetches at once, as `TmuxPoller.setLines` does, instead of waiting for the next 2 s tick.
2. When the host reports that the agent's session is unavailable, show the local no-session panel (id, state, `No active tmux session`, and the stopped note when the state is `stopped`) instead of an error line under the old capture. A link or read failure keeps today's behavior (last capture plus error line), since a local pane has no such failure. An explicit reply shape is preferred over matching error text; an older peer's error reply still shows the error line.
3. The waiting text matches the local `Waiting for tmux output...`.
4. While this machine's `ib-remote-…` session for that agent has an attached client, the pane shows the local `[opened in terminal]` panel. SPEC §20.5 says the remote window keeps that client's size, which is the reason the local pane hides its capture.

**Must stay the same:** every local pane's output. The remote rules in SPEC §20.5 not listed above.

**Done when:** the three copies of the scroll window and indicator, the three chrome caches and the four budget formulas are gone; `RemotePane` holds rendering only; SPEC §20.5 describes the parity changes; the checks pass.

### Phase 3: row and info-panel parity

**Change**
- **Wire.** Add optional `icon` (the host's `resolveAgentIcon(meta)`) and `summary` (`meta.summary ?? meta.prompt`, one line, capped) to `RemoteAgent`, `toRemoteAgents` and `parseRemoteAgent`. On receipt, sanitize them as the other fields are, and cap the icon to one character cell or two. A missing icon falls back to the same rule `resolveAgentIcon` applies to `agentType`.
- **Rows.** Remote agent rows use the local row layout: `<connector>[⚠ ]<icon> [★ ]<name>  <state>  <age>`, plus `<model>  <summary>` in full width. Age is `computeAge(createdEpoch)`. Italic, and italic plus dim while offline, remain the remote marker. The 16-cell cap on a remote state remains.
- **Orphan marker.** A remote agent whose manager is not among its peer's agents in that repo gets `⚠` and the info panel's `Manager not found` line, as a local agent does.
- **Info panel.** One renderer for both. A remote agent shows the local fields it has: Type, Full id, the nickname line, the orphan warning, Model and Summary. A `Machine: <peer> · <link>` line replaces the `Remote agent (read-only)` title. Process lights, Git Status, Sandbox and Paths wait for Phase 9.

**Must stay the same:** local rows and the local info panel; column alignment across local and remote rows; offline dimming.

**Done when:** `formatRemoteAgentRow` and `renderRemoteInfo` are gone or reduced to the remote marker and the Machine line; SPEC §20.4 lists the new fields and §20.5 the new row and panel; the checks pass.

### Phase 4: one tree builder

**Change:** per repo, build one forest over a common node: key, manager key, created epoch, state, and the row payload (local `Agent` or remote row). Apply one filter predicate (V filter, Favorites, the selected-row carve-out) and draw connectors once.

**Removed:** `recomputeConnectorsForVisible`, `visibleRemoteAgents`' connector code, and `buildVisibleList`'s rewrite of `└`/`    ` (inventory item 3).

**Must stay the same:** the current tree for every case the tests cover. That includes spawn-order interleaving and its tie rules (SPEC §20.5), cycle handling, the remote eight-level drawing cap (a bound on untrusted peer data; local stays uncapped), parent-directory groups and `Peer Only`, pins, and selection by key.

**Done when:** one connector algorithm remains; the `agent-tree`, `peer-repos` and dashboard tree tests pass unchanged; the checks pass.

### Phase 5: shared send and answer flows

**Change**
- One answer-question flow, given `{ label, send(text, controls), acknowledge() }`. It keeps: frozen while in flight, keep the draft on failure, never resend an accepted answer, retry only the acknowledge. The remote send uses `controls` for cancel and the "Waiting for <peer> to confirm…" note.
- One single-target send dialog, given `{ label, send, sendAll?, sendEsc? }`. The remote side leaves out the optional parts, as today.
- One helper for the pending-command bookkeeping that `runRemoteRowCommand` and `runRemotePermissions` repeat.

**Must stay the same:** every dialog, notice and draft rule, local and remote. The send-to-all dialog of a local send.

**Done when:** `answerPeerQuestion` and the duplicated dialog bodies are gone; the checks pass with test changes limited to moved helpers.

### Phase 6: agent handle and action table

**Change**
- An `AgentHandle` for the selected agent row, local or remote: a label, a capability set, and the actions dashboard keys run (send, merge with check, retire, pause, resume, permissions, diff, terminal, questions, favorite).
- A local handle wraps `Agent` and the `ib-commands` / `agent-actions` calls. A remote handle wraps the remote row and `PeerService`, including the pending-command entries and the "still selected after the await" checks.
- One action table maps each key to its capability, its handler, its footer hint and its help row.
- The guard becomes "refuse unless the selected row has the capability", still default-deny, still ahead of dispatch and the palette.
- The footer and help come from the table. The remote footer is the local footer filtered by capability, so it lists the keys in the local order.
- Repo headers and the system and peer coordinators go through the same table with their own capability sets.

**Must stay the same:** what every key does on every row kind. Only the remote footer's order and wording may change, toward the local one; SPEC §20.5 records it.

**Done when:** no handler opens with `if (row?.kind === "remote-agent")`; `isRemoteAllowedKey` and the hand-built remote footer strings are gone; adding a remote action means a handle method plus a table entry; the checks pass.

### Phase 7: peer protocol helpers

**Change**
- **Client.** One reply decoder for the repeated "decode, refuse `op: error`, check shape" step in `requestPane`, `requestAgentPrompt`, `requestLifecycle`, `requestAcknowledge` and `requestPermissions`. One wrapper for the "outcome unknown — check <machine>" mapping shared by lifecycle and permissions.
- **Responder.** `serveRequest`'s JSON ops become a table. The pairing re-check after an asynchronous answer (pane, diff, prompt) and the error-reply wrapping are each written once.

**Must stay the same:** every byte on the wire, every error text, every timeout, and every log line.

**Done when:** `peer-link.test.ts`, `peer-link-real.test.ts` and `service.test.ts` pass unchanged; the checks pass.

### Phase 8: right-pane modes on remote agents

**Change:** the right pane's modes work on a remote agent as on a local one, through handle methods and peer ops.

| Mode | How it reaches the remote agent |
|---|---|
| DIFF | The existing `agent-diff` op, drawn with `colorizeDiff` |
| STATUS | A new op returning what the local STATUS mode shows |
| AGENT LOG, WATCHDOG LOG, PROXY LOG | One new op reading a byte window of the named agent file, with `readAgentFileWindow`'s window rules |
| DENIALS | The same file op, parsed locally with `parseDenials` |

Each read follows the `agent-prompt` pattern: only while the mode shows, cached per agent, at most one read at a time.

**Must stay the same:** local modes; remote coordinators keep their fixed view.

**Done when:** `Not available for remote agents` remains only for modes with no remote equivalent (it should end up with none for agents); SPEC §20.4 documents the ops and their caps; the checks pass.

### Phase 9: live info-panel fields on remote agents

**Change**
- Sandbox and Paths cross in the snapshot as optional fields. Both are static meta.
- The process lights (CLI, Watchdog, Tmux) and the Git Status line (clean/dirty, head, commit count) come from one on-demand op. It is polled only while the remote agent is selected, at the local probe's interval.

**Must stay the same:** the local info panel and its probes.

**Done when:** a remote agent's info panel shows every local field; the checks pass.

### Phase 10: remaining actions on remote agents

Each action is a handle method, plus a peer op where needed:

- `N` nickname;
- `r` reassign within the peer's repo;
- `!` nuke, with the local confirmation;
- `O` diff against the manager (a base option on `agent-diff`);
- `S` snapshot (the capture is already local, so no new op);
- `[Send Esc]` in the send dialog.

Not ported:

- `w` and `G`, which open this machine's file system;
- `t` and teams, which are machine-local (SPEC §20.5: "Teams shows local rows").

**Open question, to ask Adam before this phase:** should the send dialog's send-to-all include remote agents?

**Done when:** each listed key works on a remote agent with the local dialog and notices; SPEC §20.5 updated; the checks pass.

## Process

1. **Plan review.** One `sol` agent reviews this plan against the code. Accepted findings are folded in before Phase 1.
2. **Implementation.** Per phase, one `manager` sub-agent implements on its own branch, forked from `agent/peer-and-local-share`. It may split the work among workers, and it reports when the checks pass.
3. **Review.** Two `sol` reviewers independently review the manager's branch against its phase section. They report findings and change nothing.
4. **Fix and repeat.** Every code issue and every meaningful doc issue goes back to the manager. Fresh reviewers review the fixed branch. This repeats until a round finds nothing.
5. **Merge.** Merge the manager into `agent/peer-and-local-share`, then run the full suite there. A manager from the same wave that then conflicts rebases onto the merged branch.
6. **Next wave.** Repeat until Phase 10 is merged.

## Test notes

- **Reading results.** The full suite prints too much for its summary line to survive. Read the totals from the junit file: the first `tests="` and `failures="`; `grep -B 3 "<failure"` names a failing case.
- **Known load flakes.** These pass when their file runs alone. Compare against a base run before blaming a change:
  - `update-repos-script.test.ts` timeouts (rerun with `--timeout 30000`);
  - `channels/outbox.test.ts` `pending: 1`;
  - `qualified-address.test.ts` timeouts;
  - `send-broker.test.ts` line 810;
  - `peers/receive-message.test.ts` 4000 ms `waitFor`;
  - `peers/peer-outbox.test.ts` rename `ENOENT`;
  - `peers/local-attachments.test.ts` ~5.05 s timeouts;
  - `dashboard.test.ts` "a peer start asks which paths to attach".
- **Running the CLI.** Tests that run the CLI use `runIsolatedCli` / `createCliFixture` (AGENTS.md).
