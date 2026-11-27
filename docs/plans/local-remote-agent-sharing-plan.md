# Plan: one implementation for local and remote agents

Status: Phases 1–7 merged into `agent/peer-and-local-share` as of 2026-11-27. Every phase was reviewed by two `sol` reviewers until a round found nothing, and the merged branch passes 9,871 tests with 0 failures. Adam approved Phases 8–10 on 2026-11-27 and added Phases 11 and 12 (see "Adam's decisions" under Phases). The plan was written on 2026-11-26 and revised after review round 1 ([plan-review-1.md](reviews/plan-review-1.md); all 14 findings accepted). The analysis behind it is [local-remote-agent-sharing.md](local-remote-agent-sharing.md). Section references below ("inventory item N") point there.

## Goal

Remote agents behave the same as local agents wherever the data can cross the peer link. They get there by sharing the local implementation, not by porting features one at a time. Adam, 2026-11-26: "local agents are the gold standard, so if we can have remote behave the same, we should."

## Ground rules for every phase

- **Local behavior is the reference.** A refactor phase changes nothing a local user sees. Where a remote path differs from the local one, it is changed to match local, unless the difference comes from the network. These network differences stay:
  - transfer progress;
  - cancel-until-written and "waiting for <peer> to confirm";
  - the startup human-caller decision and its denial text;
  - the "Send as attachments to <machine>" dialog;
  - holding a requested scroll offset until the larger capture arrives;
  - sanitizing peer text;
  - the remote marker (italic, dimmed while offline).
- **The type boundary stays.** No handler is ever given a local `Agent` for a remote row, and no local loader is given a remote target (SPEC §20.5). Shared code is shared presenters and flows that take plain data or a handle. Reuse never comes from building a local `Agent` out of a remote row. Phase 6 moves the boundary from the selection into an agent handle; it does not remove it.
- **Shared presenters keep the guards for remote text.** Peer text is sanitized at the wire boundary as today. A shared presenter that draws peer text keeps the remote guards for every row it draws: the own-property state-color lookup (`remoteStateColor`, so text such as `constructor` cannot pick an inherited function) and the width caps.
- **The wire follows SPEC §20.4's same-build rule.** "Both installs run the same build", so each new field or op is defined directly for the current build. A field is required unless its value can be unset. There is no fallback path for an older peer. Each new field and op gets:
  - a typed parser on the dialer (the existing string `optional()` only for nullable strings);
  - an explicit cap;
  - a SPEC §20.4 entry stating what it discloses to the paired machine.
- **New peer ops follow the existing op rules.**
  - Re-check pairing before answering.
  - Apply the requester's startup caller decision.
  - On the host, resolve the registered repo and the exact active agent, and take a closed set of inputs, never a path from the peer.
  - Cap sizes, sanitize text at the boundary, set a timeout.
  - Acceptance includes unknown input, wrong repo, unknown agent and revoked pairing.
- **Out of scope:** the teams tree, the system dashboard, Telegram.
- **Tests:**
  - A refactor phase keeps every existing expectation unchanged; only imports and moved helpers may be touched. Focused regression tests for the new shared code are welcome in every phase.
  - A parity phase changes only the expectations its visible changes require, and names them in its report.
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
| 8 | Right-pane modes on remote agents | parity (new ops) | 6, 7 | — |
| 9 | Live info-panel fields on remote agents | parity (new ops) | 8 | — |
| 10 | Remaining actions on remote agents | parity (new ops) | 9 | — |
| 11 | Tree parity and the local tree fix | parity + local fix | 6 | 8, 12 |
| 12 | Send target selector, and Send Esc on remote | feature + parity (new op) | 6, 7 | 8, 11 |

Waves: 1 → (2 ∥ 3) → (4 ∥ 5 ∥ 7) → 6 → (8 ∥ 11 ∥ 12) → 9 → 10.

Phases 8, 9 and 10 run one after another. Each one adds ops to the responder table from Phase 7, entries to `PeerServiceDeps`, and remote-selection plumbing in `syncRemotePane`; parallel branches would conflict there. Phase 12 adds one op too. It runs beside Phase 8 because its other edits are in the `s` dialog, which Phase 8 does not touch; whichever of the two merges second rebases. Phase 11 touches only the tree.

**Adam's decisions, 2026-11-27:**
1. Phases 8–10 go ahead in full.
2. The running-only filter treats a stopped remote manager with a live descendant as it treats a local one.
3. The local tree is fixed to follow SPEC §20.5's rule for cycles and repo coordinators' children.
4. The `s` dialog gets a target dropdown: this agent, all agents, local agents, remote agents.

### Phase 1: small shared helpers

**Change**
- Add one exported helper in `src/agent-cli.ts` returning `metadataCli(model) ?? "claude"`. Replace the six functions that make the same decision (inventory item 2): `isCodexAgent` and `isAgyAgent` in dashboard.ts, `RightPaneComponent.isRepoCoordinatorCodex` and `isRepoCoordinatorAgy`, and `classifyAgentCli` in agent-actions.ts and watchdog.ts. Callers that test for Codex keep using `isCodexBackedCli`.
- `formatAgentRow` and `formatCoordinatorRow` use `highlightRow`.
- Add one `sendToLocalAgent` helper for the "stage attachments, `sendStagedMessage`, notice" step. It replaces the identical `inputField.onSubmit` and `repoCoordinatorInputField.onSubmit` blocks in the `DashboardComponent` constructor. Each caller keeps its own completion: the inline fields return the acceptance boolean.
- Fix `docs/implementation-notes.md`'s claim that the per-repo coordinator pane never trims chrome.

**Must stay the same:** everything a user sees. The CLI decision must match for every input: absent, bare (`sonnet`), qualified, and unparseable.

**Done when:** the six functions are gone; existing expectations are unchanged; the checks pass.

### Phase 2: one capture view and pane poller

**Change**
- Add `src/tui/capture-view.ts`. It holds a capture's raw text, its CLI, and the chrome-slice and wrap caches. It exposes the body for (width, height, scroll offset, whether to trim chrome, optional error line), `statusLines(width)`, and the capture-size budget (`max(200, height + scrollBack + 10)`). All four panes render their normal path through it: local agent, system coordinator, per-repo coordinator section, and `RemotePane`. Each pane keeps its own placeholder states.
- The capture budget is computed once. Remote still applies `clampPaneLines`, which is a wire limit.
- Each pane keeps its own pinning and scroll semantics. These become options of the view, not copies:
  - the per-repo coordinator stays bottom-pinned and trims trailing blank rows; the others stay top-pinned;
  - local panes clamp the stored offset to the wrapped output, as today;
  - `RemotePane` keeps holding the requested offset and clamping what it shows, because its larger capture arrives on a later read (a network difference).
- Split polling out of `RemotePane` into a peer pane poller with `TmuxPoller`'s shape: target, lines, output and error callbacks, stale-result discard, unchanged-output skip. Keep its rules: at most one read per peer, the 2 s interval, pause while a dialog shows, and the 15 s deadline and keep rule of SPEC §20.4–20.5.

**Remote parity in this phase**
1. A larger capture budget fetches at once, as `TmuxPoller.setLines` does, instead of waiting for the next 2 s tick. The usual one-read-per-peer rule still applies.
2. When the host's agent session is unavailable, show the local no-session panel (id, state, `No active tmux session`, and the stopped note when the state is `stopped`). The host signals this with an explicit `agent-pane` reply shape defined in SPEC §20.4; the viewer does not match error text. A link or read failure keeps today's last capture plus error line, since a local pane has no such failure.
3. The waiting text matches the local `Waiting for tmux output...`.
4. While this machine's `ib-remote-…` session for that agent has an attached client, the pane shows the local `[opened in terminal]` panel. SPEC §20.5 says the remote window keeps that client's size, which is the reason the local pane hides its capture.

**Must stay the same:** every local pane's output and scroll behavior. The remote rules in SPEC §20.5 not listed above.

**Tests:**
- Scrolling back before the larger capture arrives, and after it does.
- Logical lines joined by `tmux -J`.
- A reply trimmed by `encodePane`'s byte cap.
- The 5,000-line wire cap.
- A resize while scrolled back.
- The new no-session reply.

**Done when:** the three copies of the scroll window and indicator, the three chrome caches and the four budget formulas are gone; `RemotePane` holds rendering only; SPEC §20.4–20.5 describe the parity changes and the reply shape; the checks pass.

### Phase 3: row and info-panel parity

**Change**
- **Wire.** Add two required fields to `RemoteAgent`, `toRemoteAgents` and `parseRemoteAgent`:
  - `icon`: the host's `resolveAgentIcon(meta)`. On receipt, sanitize it and cap it to one character cell or two.
  - `summary`: a one-line excerpt of `meta.summary ?? meta.prompt`, capped at 160 characters, as the local row shows.

  Update SPEC §20.4: its "ten fields" and "excludes prompts" sentences become "includes a 160-character one-line excerpt of the summary or prompt". The full prompt stays on demand (`agent-prompt`). Test the snapshot's 1 MB cap with many agents at the maximum excerpt length.
- **Rows.** Remote agent rows use the local row layout: `<connector>[⚠ ]<icon> [★ ]<name>  <state>  <age>`, plus `<model>  <summary>` in full width. Age is `computeAge(createdEpoch)`. Italic, and italic plus dim while offline, remain the remote marker. The 16-cell cap on a remote state remains.
- **Safe state color.** The shared row formatter and info panel look up state colors with the own-property rule of `remoteStateColor`. Test peer states named `constructor`, `toString` and `__proto__` through both.
- **Orphan marker.** A remote agent whose manager is not among its peer's agents in that repo gets `⚠` and the info panel's `Manager not found` line, as a local agent does.
- **Info panel.** One renderer for both, taking plain fields rather than a fabricated `Agent`. A remote agent shows the local fields it has: Type, Full id, the nickname line, the orphan warning, Model and Summary. A `Machine: <peer> · <link>` line replaces the `Remote agent (read-only)` title. Process lights, Git Status, Sandbox and Paths wait for Phase 9.

**Must stay the same:** local rows and the local info panel; column alignment across local and remote rows; offline dimming.

**Done when:** `formatRemoteAgentRow` and `renderRemoteInfo` are gone or reduced to the remote marker and the Machine line; SPEC §20.4 lists the new fields and their disclosure, and §20.5 the new row and panel; the checks pass.

### Phase 4: one tree builder

**Change:** per repo, build one forest over a common node: key, manager key, created epoch, state, and the row payload (local `Agent` or remote row). Apply one filter predicate (V filter, Favorites, the selected-row carve-out) and draw connectors once.

**Removed:** `recomputeConnectorsForVisible`, `visibleRemoteAgents`' connector code, and `buildVisibleList`'s rewrite of `└`/`    ` (inventory item 3).

**Must stay the same:** the current tree for every case the tests cover. That includes:
- spawn-order interleaving and its tie rules (SPEC §20.5);
- cycle handling;
- the remote eight-level drawing cap (a bound on untrusted peer data; local stays uncapped);
- parent-directory groups and `Peer Only`;
- pins, and selection by key.

**Done when:** one connector algorithm remains; the existing `agent-tree`, `peer-repos` and dashboard tree expectations pass unchanged; the checks pass.

### Phase 5: shared send and answer flows

**Change**
- One answer-question flow, given `{ label, send(text, controls), acknowledge() }`. It keeps: frozen while in flight, keep the draft on failure, never resend an accepted answer, retry only the acknowledge. The remote send uses `controls` for cancel and the "Waiting for <peer> to confirm…" note.
- One single-target send dialog, given `{ title, send, sendAll?, sendEsc? }`. It serves:

  | Dialog | Title | Optional parts |
  |---|---|---|
  | `handleSend` (single target) | `Send message to <id>:` | send-to-all, [Send Esc] |
  | `handleSendToRepoCoordinator` | `Send message to <id> (coordinator):` | [Send Esc]; no send-to-all |
  | `handleSendToRemote` | as today | none |

  Each keeps its close rule: a local dialog closes on acceptance and keeps the draft on failure; a remote one closes once the send is pending.
- One helper for the pending-command bookkeeping that `runRemoteRowCommand` and `runRemotePermissions` repeat.

**Must stay the same:** every dialog, notice and draft rule, local and remote. The send-to-all behavior of a local send.

**Done when:** `answerPeerQuestion` and the duplicated dialog bodies are gone; existing expectations are unchanged; the checks pass.

### Phase 6: agent handle and action table

**Change**
- An `AgentHandle` for the selected agent row, local or remote: a label, a capability set, and the actions dashboard keys run (send, merge with check, retire, pause, resume, permissions, diff, terminal, questions, favorite).
- A local handle wraps `Agent` and the `ib-commands` / `agent-actions` calls. A remote handle wraps the remote row and `PeerService`, including the pending-command entries and the "still selected after the await" checks.
- One action table maps each key to its capability, its handler, its footer hint and its help row.
- The guard becomes "refuse unless the selected row has the capability", still default-deny, still ahead of dispatch and the palette. It keeps today's contextual exceptions:
  - QUESTIONS (`g`, Enter and Esc while a remote agent's questions show);
  - a remote-only header's `c`;
  - a peer coordinator's resize and mode-jump notices;
  - `;`/`l` scrolling.
- The footer and help come from the table. The remote footer is the local footer filtered by capability, so it lists the keys in the local order.
- Repo headers and the system and peer coordinators go through the same table with their own capability sets.

**Must stay the same:** what every key does on every row kind. Only the remote footer's order and wording may change, toward the local one; SPEC §20.5 records it.

**Tests:** a matrix of row kind (local agent, local repo header, system coordinator, remote agent, remote-only header, peer coordinator) × every key, through both direct keys and the command palette. It covers default denial of an unknown action, the contextual exceptions above, and that a local and a remote agent with the same id never reach each other's handle.

**Done when:** no handler opens with `if (row?.kind === "remote-agent")`; `isRemoteAllowedKey` and the hand-built remote footer strings are gone; adding a remote action means a handle method plus a table entry; the checks pass.

### Phase 7: peer protocol helpers

**Change**
- **Client.** One reply decoder for the repeated "decode, refuse `op: error`, check shape" step in `requestPane`, `requestAgentPrompt`, `requestLifecycle`, `requestAcknowledge` and `requestPermissions`. One wrapper for the "outcome unknown — check <machine>" mapping shared by lifecycle and permissions.
- **Responder.** `serveRequest`'s JSON ops become a table. The pairing re-check after an asynchronous answer (pane, diff, prompt) and the error-reply wrapping are each written once. This table is where Phases 8–10 add ops.

**Must stay the same:** every byte on the wire, every error text, every timeout, and every log line.

**Done when:** `peer-link.test.ts`, `peer-link-real.test.ts` and `service.test.ts` pass unchanged; the checks pass.

### Phase 8: right-pane modes on remote agents

Two parts, in order, under one manager.

**8a. Host read ops.** Each returns what the local loader shows, computed on the host with the local code:

| Mode | Op returns | Local loader it matches |
|---|---|---|
| DIFF | `diffAgent`'s output as sanitized display text, capped | `loadDiff` |
| STATUS | `statusAgent`'s output, the same way | `loadStatus` |
| AGENT LOG, WATCHDOG LOG, PROXY LOG | A byte window of one file | `loadTailLog` |
| DENIALS | The host's `parseDenials` over the whole `agent.log`, capped by count and bytes | `loadDenials` |

- The DIFF op is separate from the existing `agent-diff` patch, which stays for `o`: the patch includes uncommitted work against `main`, while the pane shows the committed branch against its parent.
- The log op takes a closed enum (`agent-log`, `watchdog-log`, `proxy-log`) that the host maps to its file names, plus bounded integer window inputs. It replies with the file size and window metadata `readAgentFileWindow` uses, and its text is sanitized with newlines kept.
- DENIALS counts every denial in the log, not just those in a window, as locally.

**Tests:**
- DIFF: a managed agent with commits only on its parent, uncommitted edits, a binary change, and an empty diff.
- DENIALS: a denial older than any window, and repeated denials.
- Log op: path-like or unknown file names, wrong repo, unknown agent, revoked pairing.

**8b. Shared presentation.** The right pane draws these modes for a remote agent through the local mode code:
- the full-width modes (`FULL_WIDTH_MODES`) leave the split as locally;
- focus, scrolling and cache invalidation per mode match the local ones;
- tail logs follow the local window-coverage and growth rules;
- reads happen only while the mode shows, at most one at a time, as `RemotePrompt` does.

ERRORS is this dashboard's own list (errors and orphaned local tmux sessions), not agent data. On a remote row it shows that list as it does on a local row.

**Must stay the same:** local modes; remote coordinators keep their fixed view.

**Done when:** `Not available for remote agents` is no longer shown for any mode on a remote agent; SPEC §20.4 documents each op, its inputs, caps and disclosure; the checks pass.

### Phase 9: live info-panel fields on remote agents

**Change**
- Sandbox and Paths cross in the snapshot as display projections with typed parsers. Sandbox is the host's `kernelSandboxStatus` text. Paths is the three lists the panel shows, capped by count and length. The SPEC records the disclosure.
- The process lights (CLI, Watchdog, Tmux) and the Git Status line (clean/dirty, head, commit count) come from one on-demand op. It is polled only while the remote agent is selected, at the local probe's interval.

**Must stay the same:** the local info panel and its probes.

**Done when:** a remote agent's info panel shows every local field; the checks pass.

### Phase 10: remaining actions on remote agents

Each action is a handle method, plus a peer op where needed:

- **`N` nickname.**
- **`!` nuke,** with the local confirmation.
- **`O` diff against the manager:** a base option on `agent-diff`.
- **`r` reassign.** The host resolves the picker's candidates with the local rules (`meta.worker`, same repo, archived, descendants), since the snapshot does not carry them. It revalidates the chosen manager immediately before calling `reassignAgent`. Test custom worker types, descendants, the same ids on different machines and repos, and a parent that changes while the picker is open.
- **`S` snapshot.** The host runs its local snapshot code for its agent: a fresh capture, state detection, the wrapped and unwrapped files under its agent's debug-logs and its snapshots directory, and the note. It returns the snapshot text. The viewer writes a copy into its own snapshots directory under a name built from validated ids, never from a peer-supplied path, and shows the local notice.
- **`@` jump.** It lists and selects remote agents as local ones, through the shared selection and the handle. Today `handleFuzzyAgent` filters them out and SPEC §20.5 says the jump offers local rows; both change.

Not ported:

- `w` and `G`, which open this machine's file system;
- `t` and teams, which are machine-local (SPEC §20.5: "Teams shows local rows").

`[Send Esc]` on a remote agent is in Phase 12, with the rest of the `s` dialog.

**Done when:** each listed key works on a remote agent with the local dialog and notices; SPEC §20.4–20.5 updated; the checks pass.

### Phase 11: tree parity and the local tree fix

Adam's decisions 2 and 3. This phase changes what the tree shows, on purpose, in three ways.

**Change**
1. **Vanishing local agents come back.** Local agents follow the rule SPEC §20.5 gives and the remote tree already uses (`machineForest` in `src/tui/peer-repos.ts`):
   - a manager cycle is entered at its first agent;
   - a self-managed agent is a root;
   - the children of a hidden repo coordinator sit at the root.
   Today `buildAgentTree` / `flattenAgentTree` drop all three, and everything below them. Build the local forest from `meta.manager` with the same rule and the same code as the remote one, so one rule decides nesting for both. Phase 4 kept local nesting from flat-list depth only to stay identical to the old output. Keep each agent's orphan flag as it is: a cycle member, a self-managed agent and a coordinator's child are not orphans.
2. **Running-only parity.** A stopped remote manager with a live descendant stays visible under running-only, as a local one does (`subtreeHasNonStopped`). One predicate decides both.
3. **Shared header flags.** A shared repo header's running and non-stopped flags count the remote rows that show, as `hasAgents` already does. These flags feed the V filter's empty-repo rule.

**Must stay the same:** every other tree output. Phase 4's equivalence test keeps passing for every input outside the three changes. Its old-algorithm fixture states each of the three as an expected difference, as it already does for duplicate legacy registry names.

**Tests:**
- a local two-agent cycle, a self-managed agent, and a local repo coordinator with children (and grandchildren);
- each under every V filter and Favorites, and selected;
- a stopped remote manager with a live child under running-only;
- a shared header whose only running agent is remote.

**Done when:** the three changes hold for local and remote alike. SPEC §20.5 says so: its cycle and coordinator sentences now hold for local agents too, and the running-only and header rules name both kinds. The checks pass.

### Phase 12: send target selector, and Send Esc on remote

Adam's decision 4. Today the only way to send to everyone is a dim `[ALL] Ctrl-A: send to all` line in a local agent's `s` dialog. It is easy to miss, and remote rows do not have it.

**Change**
1. **A visible target field.** The `s` dialog of a local agent and a remote agent shows a target field (`To: <agent>`) in place of the `[ALL]` line. It has four choices:
   - this agent (the default);
   - all agents;
   - local agents;
   - remote agents.

   It works like a dropdown: Tab reaches it like the dialog's buttons, and Enter or Space opens the list of choices. Ctrl-A stays as a shortcut that cycles the choices. The repo coordinator's and the system coordinator's `s` dialogs keep their single target, as today.
2. **Who each choice reaches.**
   - **Local agents:** today's send-to-all set (non-archived agents with an active tmux session).
   - **Remote agents:** every remote agent row of a connected peer whose state is not `stopped`. Repo coordinators are excluded, as on the local side.
   - **All agents:** both sets together.
   - **Denial:** while the startup caller decision denies remote sends, the remote choices show the denial and send nothing.
3. **How a fan-out sends.** Each local recipient gets today's staged local send; each remote recipient gets a remote send.
   - **Attachments:** the path dialog is shown once per submit, not once per recipient. Local recipients get the local "Copy paths to /tmp:" choice, and remote recipients get the "Send as attachments to <machines>:" choice, once for all machines.
   - **Retry:** the accepted-recipient retry rule covers remote recipients too, keyed by full id. A retry of the same draft resends only to the recipients not yet accepted; an edited draft goes to everyone.
   - **Pending sends:** a remote fan-out shows pending entries in the header alert as single remote sends do. Esc cancels the ones not yet written.
   - **Result:** the result notice counts both kinds: `Sent to N agents (L local, R remote)`, or `…, F failed — press Send to retry`.
4. **`[Send Esc]` on a remote agent.** It reaches the remote agent through a new peer op. The host resolves the registered repo and the exact active agent and sends Escape to its tmux session, as the local `[Send Esc]` does. It follows the op rules in the ground rules.

**Must stay the same:**
- a single-target send, local or remote;
- every dialog and notice the selector does not touch;
- the coordinators' `s` dialogs.

**Tests:**
- each choice on a local and a remote row;
- a partial failure and its retry across both kinds;
- a cancelled path dialog for each kind;
- the caller denial;
- remote `[Send Esc]`, including wrong repo, unknown agent and revoked pairing.

**Done when:** the selector works as described. SPEC §20.5 (the `s` dialog) and §20.4 (the Esc op and what it discloses) are updated, and the checks pass.

## Found during implementation

These gaps came up while phases ran. Each is outside its phase's scope, so it is recorded here rather than fixed silently.

**Fixed in a phase**
- **The attach state after `C` (Phase 2).** It was checked only on selection, so `C` on an already-selected detached row never showed `[opened in terminal]`. This was true locally as well as remotely. After `C`, the dashboard now watches the attach state while the row stays selected, for local and remote agents alike.

**Scheduled in Phase 11 (Adam, 2026-11-27)**
- **Running-only filter.** It keeps a stopped local manager that has a live descendant, but hides a stopped remote one (Phase 4 report).
- **Shared repo header.** It takes `hasAgents` from the remote rows that show, but its running and non-stopped flags are local-only (Phase 4 report).
- **Vanishing local agents.** Members of a local manager cycle, a self-managed agent, and the children of a local repo coordinator never reach the local flat list, contradicting SPEC §20.5 (Phase 4 report). Adam: fix the tree.

**Open: parity gaps (remote differs from local)**
- **Path dialog over a local send or answer.** The local path dialog (`Copy paths to /tmp:`) replaces the frozen `s` or answer dialog and closes it. Once it is confirmed, a failed send or acknowledge leaves no dialog to retry from, only the notice. A remote send's path dialog brings back the dialog under it (Phase 5; left as it was, since Phase 5 is a refactor).
- **A thrown acknowledge from `A`.** On a local question it shows `Error: Error: <reason>`; on a peer's question it shows `Acknowledge failed: <reason>`. Phase 5 changed only the answer dialog's text for the same throw (review round 1).

**Open: local behavior that contradicts SPEC §20.5**
- **Single-repo header.** A single registered repo gets its header only when a peer reports at least one repo; peer coordinator rows alone do not trigger it (Phase 4 report).

## Process

1. **Plan review.** One `sol` agent reviewed this plan (round 1, linked above). Its findings are folded in.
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
