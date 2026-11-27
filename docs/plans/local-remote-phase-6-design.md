# Phase 6 working design: agent handle and action table

Working note for the Phase 6 workers of [the sharing plan](local-remote-agent-sharing-plan.md). Read the plan's "Ground rules" and "Phase 6" first. This note fixed the decisions the workers shared. The behavior it describes is now in SPEC §20.5 ("How the guard decides", "Footer") and the code map in docs/implementation-notes.md ("Agent handle", "Action table", "Adding an action"); those are authoritative, and this note is kept as the record of how the phase was split and what was decided. Two things changed while the workers ran: the handle's method shapes are worker A's (see the implementation notes), and a footer hint shows only when its entry's `when` also holds, which keeps `c: clone here` off local headers, since a local row has every capability.

## The rule that overrides everything

This is a refactor. **What every key does on every row kind stays as it is, with direct keys and the palette alike.** Row kinds: local agent, local repo header, system coordinator, team anchor and team member (Teams tab), remote agent, remote-only header, peer coordinator, and no selection. Every existing test expectation passes unchanged; only imports, moved helpers and renamed methods may change in test files. The single allowed visible change is the remote footer (below).

Tests spy on `agentActions.*` through the module namespace (`spyOn(agentActions, "handleRetire")`). So the action table must call handlers as `agentActions.handleX(...)` at call time from another module, never through a reference captured at load time or an intra-module call.

## Shared modules (already on the branch)

- `src/tui/row-access.ts`: the `Capability` vocabulary, `ALL_CAPABILITIES`, `REMOTE_ROW_CAPABILITIES` (what every remote row has), `RowAccess` (`capabilities` + `refusal(capability)`), `LOCAL_ROW_ACCESS` (every capability, refusal silent), `REMOTE_REPO_HEADER_ACCESS`, `PEER_COORDINATOR_ACCESS` (with the "resize from a local row" and "view mode is fixed for remote coordinators" refusals), `REMOTE_READ_ONLY_NOTICE` and `READ_ONLY`.
- `src/tui/agent-handle.ts`: `AgentHandle` (`where`, `label`, `key`, `name`, `capabilities`, `refusal`), `localAgentHandle`, `remoteAgentHandle`, `selectedAgentHandle(ctx)` and `selectedRowAccess(ctx)`.

The capability sets reproduce today's guard exactly:

| Row | Capabilities |
|---|---|
| Any local row (and no selection) | all, including `input` |
| Remote agent | remote set + scroll, questions, send, terminal, mark; plus merge, retire, pause, resume, permissions, diff unless its type is `repo-coordinator` |
| Remote-only header | remote set + mark, clone-here |
| Peer coordinator | remote set − resize, pane-cycle, mode-jump; + scroll, send, mark |

`input` is the capability of a key that names no action: local rows pass it on (it can be editor text further down `handleInput`), remote rows refuse it with the read-only notice.

## Worker A: the handle

Owns `src/tui/agent-handle.ts` and `src/tui/agent-actions.ts`.

- Give `AgentHandle` the actions the dashboard keys run: send, merge with its check, retire, pause, resume, permissions, diff (`o`), terminal (`C`), questions (answer and acknowledge of a question asked by this agent), favorite (`key` and `name`, already there). Design the method shapes; operations-level methods are preferred (the handle does the machine-specific call and its notices; the handler keeps the shared UI flow: `retireDialog`, `pauseDialog`, `mergeDialog`, `showSendDialog`, `showAddPermissionDialog`, `showAnswerDialog`).
- The local handle wraps `Agent` and the `ib-commands` / `agent-permissions` / staged-send calls. The remote handle wraps the remote row and the peer calls the ctx already exposes (`runRemoteRowCommand`, `runRemotePermissions`, `submitRemoteMessage`, `acknowledgePeerQuestion`, `peerService`), including the pending-command entries (they stay in the dashboard's `withPendingCommand`, which the handle calls) and the "still selected after the await" checks (`isRemoteRowSelected` moves into the remote handle).
- Rewire every handler that reads `ctx.remoteSelection` or branches on a remote row kind: `handleRetire`, `handleResume`, `handlePause`, `handleMerge`, `handleSend` / `handleSendToRemote`, `handleAddPermission`, `handleNewAgent`, `openDiffTool`, `handleOpenGhosttyTmux`, `handleCloneHere`, `answerTarget`, `handleAcknowledgeQuestion`, `handleGoToQuestionAgent`. After this, no handler opens with `if (row?.kind === "remote-agent")`, and none reads `ctx.remoteSelection` itself; the factories in agent-handle.ts are the only readers. The remote-only header and the peer coordinator are not agents: give them small typed accessors or handles in agent-handle.ts (for example a peer coordinator's send target, a remote header's New Agent repo and Clone here source) so handlers do not branch on a `RemoteEntry`.
- Keep `ActionCtx`'s existing fields (tests build mock contexts with `remoteSelection`, `runRemoteRowCommand`, ...). Add fields only if needed.
- Do not touch `src/tui/dashboard.ts`'s `handleInput`, guard, palette or footer (Worker B owns them). Keep `DashboardComponent.runRemoteRowCommand` / `runRemotePermissions` (dashboard tests call them).

## Worker B: the action table, guard, palette, footer and help

Owns a new `src/tui/action-table.ts` and the dispatch side of `src/tui/dashboard.ts`.

- **Table.** One list of entries: `{ id, keys, capability, when?, run, palette?, footer?, help? }`. `run` calls `agentActions.handleX(d)` lazily or a public dashboard method that holds the body moved out of `handleInput` (navigation, tabs, resize, filter, pane cycling, scroll, `.`, `H`, `c` clear errors, Enter/Esc on lists). Keys match as today (`data === "j"`, `matchesKey(data, Key.down)`, ...).
- **Resolution.** A key resolves to the first entry whose keys match and whose `when` holds, trying entries with a `when` before the one without (the fallback). The overlapping keys and today's precedence:
  - `x`: manage team (team anchor is the active selection) → manage member (`teamMemberRowForX`) → kill system coordinator → remove repo (local header, no agent) → retire (fallback; a remote agent lands here).
  - `c`: clone here (remote-only header) → clear errors (fallback; it checks ERRORS itself).
  - `r`: rename repo (local header, no agent) → reassign.
  - `t`: manage roster (team anchor active) → add to team (with the member row's agent, as today).
  - `.`: pin (a local or remote-only header) → mark (agent favorite, else `Select an agent or repo header`).
  - `g`: go to question (QUESTIONS and the list is on screen: `!remoteSelection || remoteQuestionsVisible`) → STATUS.
  - Enter: kill orphans (ERRORS with orphans) → answer (QUESTIONS; it checks the list is not empty). No fallback.
  - Esc: acknowledge (QUESTIONS; it checks the list is not empty). No fallback.
- **Guard.** `capability = action?.capability ?? "input"`; refuse unless `selectedRowAccess(this).capabilities` has it; on refusal show `refusal(capability)` when it is not null. It stays where `refuseOnRemoteRow` is called today (ahead of dispatch) and in the palette's `onSelect`. Rename `refuseOnRemoteRow` (for example `refuseKey(key)` / `refuseAction(action)`) and update the few test call sites. `isRemoteAllowedKey` goes; tests that call it switch to a table-based check with the same expectations (for example `rowAllowsKey(key, access)`).
- **Palette.** Entries with a `palette` label, in today's order (an explicit id list). A palette entry runs its action directly (no key resolution): palette STATUS jumps to STATUS even in QUESTIONS, palette retire runs `handleRetire`, palette clone runs `handleCloneHere` on any row, as today. Mode jumps have capability `mode-jump`, QUESTIONS `questions`.
- **Footer.** From the table: two layouts, each an ordered list of entries with footer hints, rows 1 and 2, the exact local footers of today.
  - Agent layout (every row but a header): `j/k: select    J/K: repo    ;/l: scroll    p/n: pane    q: questions[ (N)]    s: send    m: merge` + error badge / `HH:MM  @: jump    /: commands    a: new agent    ?: help    h: setup    x: retire`.
  - Header layout (local and remote-only headers): `j/k: select    J/K: repo    ;/l: scroll    p/n: pane    q: questions[ (N)]` + error badge / `HH:MM  @: jump    /: commands    a: new agent    ?: help    h: setup    A: add repo[    f: fix]    c: clone here`. `f: fix` shows only with resolvable warnings, as today. `c: clone here` is last; only a remote-only header has `clone-here`, so no local footer shows it.
  - Each hint shows only when the selected row has its entry's capability. Local footers are byte-identical to today. The hand-built remote footer strings, the `a`/`h` "last and whole" rule and the `remoteSelected` / `remoteRepoSelected` / `remoteAgentSelected` / `remoteCoordinatorVisible` flags go.
  - Decided with the manager (2026-11-26): this drops `1/2/3: tab`, `V: filter`, `[ ] { }: resize`, `I: peers tab`, `C: terminal`, `o: diff`, `R/P: resume/pause` and `.: favorite` / `.: pin` from the remote footers. They stay in `?` help. Only the footer expectations this requires may change in `dashboard.test.ts` ("the footer lists only the keys a remote row allows…").
- **Help.** `handleHelp` builds the same lines as today from the table's help rows (section order Navigation, Panes, Scroll, Actions, Team (Teams tab), Repo, Open, App; rows in table order within a section; a row's key label may name several keys, as `x / !`, `d / g / e / q`, `+ / A`). Output is byte-identical (the Status rows stay as they are). `handleHelp` stays exported from agent-actions.ts (tests import it there); a lazy import cycle between agent-actions.ts and action-table.ts is acceptable if neither reads the other at load time.

## Worker C (after A and B): the test matrix

Row kind × every key, through direct keys and the palette, as the plan's Phase 6 "Tests" says: default denial of an unknown action, the contextual exceptions (QUESTIONS `g`/Enter/Esc, a remote-only header's `c`, a peer coordinator's resize and mode-jump notices, `;`/`l`), and a local and a remote agent with the same id never reaching each other's handle.
