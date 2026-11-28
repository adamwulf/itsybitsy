# Plan: one implementation for local and remote agents

Status: all twelve phases merged into `agent/peer-and-local-share` as of 2026-11-28; the merged branch passes 10,841 tests with 0 failures and `bunx tsc --noEmit` is clean. Phases 1–7 merged on 2026-11-27; Adam then approved Phases 8–10 and added Phases 11 and 12 (see "Adam's decisions" under Phases). Every phase was reviewed by two `sol` reviewers per round. Phases 1–9, 11 and 12 merged after a round that found no production issue. Phase 10 merged after its third round, whose two findings (paced tab expansion and an order-free test) the coordinator reviewed directly, without a fourth round. What each phase found outside its scope, and what review declined, is in "Found during implementation". The plan was written on 2026-11-26 and revised after review round 1 ([plan-review-1.md](reviews/plan-review-1.md); all 14 findings accepted). The analysis behind it is [local-remote-agent-sharing.md](local-remote-agent-sharing.md). Section references below ("inventory item N") point there.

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

Phases 8, 9 and 10 run one after another. Each one adds ops to the responder table from Phase 7, entries to `PeerServiceDeps`, and remote-selection plumbing in `syncRemotePane`; parallel branches would conflict there. Phases 8, 11 and 12 can run at the same time if they keep to their own areas:
- **Phase 8:** the right-pane modes.
- **Phase 11:** the tree pipeline and its consumers.
- **Phase 12:** the `s` dialog, the fan-out, and the Esc op.

They still meet in several places. Phases 8 and 12 both add ops in `src/peers/peer-link.ts`, wiring in `src/peers/service.ts`, and integration in `src/tui/dashboard.ts`, with their tests and docs. Phase 12 also reads the local recipient set that Phase 11 changes. Whichever merges second rebases and reruns the full suite, including the tree, send and right-pane mode tests (plan review round 2, finding 11).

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
- Sandbox crosses in the snapshot as a display projection with a typed parser: the host's `kernelSandboxStatus` text. The SPEC records the disclosure.
- The process lights (CLI, Watchdog, Tmux), the Git Status line (clean/dirty, head, commit count) and Paths come from one on-demand op. It is polled only while the remote agent is selected, at the local probe's interval. Paths is the three lists the panel shows, capped by count and length and cut where the widest panel's line ends.
- Review round 1 moved Paths from the snapshot into the op: at their maximum sizes, every agent's paths in every poll cut the snapshot from over 800 agents to 304, while the panel shows Paths only for the selected agent, when the op runs.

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

Adam's decisions 2 and 3. This phase changes what the tree shows, on purpose, in three ways. Revised after plan review round 2 (findings 1, 2 and 9).

**Change**
1. **Vanishing local agents come back.** Local agents follow the rule SPEC §20.5 gives and the remote tree already uses (`machineForest` in `src/tui/peer-repos.ts`):
   - a manager cycle is entered at its first agent;
   - a self-managed agent is a root;
   - the children of a hidden repo coordinator sit at the root.

   Today all three, and everything below them, are lost in `buildAgentTree` / `flattenAgentTree`, before the tree component ever sees them. The ordinary unfiltered view also passes `flattenAgentTree`'s rows straight through. So the fix goes into that watcher pipeline itself. One nesting rule, in shared code, serves local and remote alike.

   Breaking a cycle must leave the `Agent.children` graph acyclic: the entry agent's link to its manager is not a child edge. Every recursive walk over it then stays finite. Check each one: `flattenAgentTree`, `subtreeHasRunning`, `subtreeHasNonStopped`, `collectAgents` and `findManagerInTree` in `src/index.ts`, `getDescendantIds` in `src/tui/agent-actions.ts`, and any other walk you find.

   Keep each agent's orphan flag as it is: a cycle member, a self-managed agent and a coordinator's child are not orphans. Teams membership already comes from the complete agent list (`refreshTeamsTree`); keep it that way. The CLI shows the same agents too (`ib list` and the other tree output), and SPEC records it.
2. **Favorites follow the manager chain, not the drawn tree.** A favorite's descendants are every agent whose `meta.manager` chain reaches it, with the cycle guard (SPEC §17.1). This is decided from the manager links, apart from the cycle-broken display forest. Plan review round 2 reproduced the gap with today's `favoriteNodes`: in a cycle A→B→C→A drawn as A→C→B, favoriting C omits A. The same rule applies to remote rows.
3. **Running-only parity.** A stopped remote manager with a live descendant stays visible under running-only, as a local one does (`subtreeHasNonStopped`). One predicate decides both.
4. **Shared header flags.** A shared repo header's running and non-stopped flags count the remote rows that show, as `hasAgents` already does. These flags feed the V filter's empty-repo rule.

**Must stay the same:** every other tree output. The Phase 4 equivalence test cannot prove this as it is: its `buildLocal` runs the production `buildAgentTree` / `flattenAgentTree`, so a fix there changes both sides. Keep an independent copy of the pre-change local pipeline in the test as the oracle's input, and keep exact comparison for every case the four changes do not touch. Give each intentional difference its own explicit fixture, with its old and new output; do not exempt every scenario that contains a cycle.

**Tests:**
- local two- and three-agent cycles (favoriting each member in turn), a self-managed agent, and a local repo coordinator with children and grandchildren;
- the same for remote agents where it applies;
- each under every V filter and Favorites, and selected;
- header flags, connectors, orphan flags, the Favorites empty hint, and navigation (J/K, selection by key) after the list is republished;
- the consumers: `ib list` and the other CLI tree output, the TREE and REPO panes, reassign's picker, the `@` jump, and the selection mirror between Agents and Teams;
- a stopped remote manager with a live child under running-only;
- a shared header whose only running agent is remote.

**Done when:** the four changes hold for local and remote alike. SPEC §20.5 says so: its cycle and coordinator sentences now hold for local agents too, and the running-only and header rules name both kinds. SPEC §17.1's Favorites rule names the manager chain. The checks pass.

### Phase 12: send target selector, and Send Esc on remote

Adam's decision 4. Today the only way to send to everyone is a dim `[ALL] Ctrl-A: send to all` line in a local agent's `s` dialog. It is easy to miss, and remote rows do not have it. Revised after plan review round 2 (findings 3–8 and 10).

**Change**
1. **A visible target field.** The `s` dialog of a local agent and a remote agent shows `To: <choice> ▾` in place of the `[ALL]` line. It has four choices:
   - this agent (the default);
   - all agents;
   - local agents;
   - remote agents.

   It works like a dropdown. The textarea dialog gains a `target` focus and an open-list state:
   - **Focus order:** text → target → Cancel → Send → [Send Esc].
   - **On the field:** Enter or Space opens the list.
   - **In the open list:** j/k or the arrows move, Enter commits, and Esc collapses the list without closing the dialog. Tab and Shift-Tab collapse it and move focus. This Esc is handled before the dialog's own Esc.
   - **Ctrl-A** cycles the choices from any focus, as it toggled `[ALL]`.
   - **While a send is in flight,** the field is frozen like the rest of the dialog.

   The repo coordinator's and the system coordinator's `s` dialogs, and every other textarea dialog, are unchanged.
2. **Who each choice reaches.** Recipients are read from unfiltered sources when Send is pressed, never from the visible tree, so V and Favorites do not change them.
   - **Local agents:** today's send-to-all set: every non-archived agent with an active tmux session in the watcher's full flat list, across repos. After Phase 11 this includes the agents it brings back.
   - **Remote agents:** every remote agent row of a connected peer whose state is not `stopped`, from all peer repos. Repo coordinators are excluded, as on the local side.
   - **All agents:** both sets together.
   - **Identity:** every recipient is keyed by its full id (`<machine>/<repo>/<agent>`). That applies to the accepted-recipient ledger too, which today uses the bare `agent.id` and so confuses two agents with one id in two repos.
   - **Denial:** while the startup caller decision denies remote sends, All and Remote are refused before any path dialog or delivery, local included, with the denial notice. Local stays usable.
   - **Nobody to send to:** a choice with no recipients sends nothing and says so, as today.
3. **Attachments: one decision per submit.** It is made from the original text, before anything is sent.
   - **Paths are resolved once,** against one checkout: the selected agent's repo on this machine. For a remote row, that is this machine's checkout of the same registry name. Without a checkout, relative paths are not offered, as for a remote send today.
   - **One picker lists each candidate file once.** A checked file reaches each recipient kind by its own rule:
     - local recipients get a local copy, except a `/tmp` file, which a local agent can read as it is;
     - remote recipients get it as an attachment, `/tmp` included.
   - **When the send includes remote recipients,** the picker's title names the recipient count and the total bytes that will cross the link, since each remote recipient receives its own copy.
   - **Payloads are prepared once:** the local copies staged once, and the remote attachments staged once and streamed to each remote recipient from that one staging. The staging is removed when the last recipient finishes.
   - **Cancelling the picker** sends to nobody and brings the dialog back with its draft.
4. **Dispatch.**
   - **Local recipients** are sent as today, in order.
   - **Remote recipients** go one at a time per destination peer. This matches the receiver's one-attachment-transfer-per-peer rule (SPEC §20.4), with at most two peers at once.
   - **A `busy, try again` reply** puts that recipient back at the end of its peer's queue, up to 3 tries; after that it is failed.
   - **A remote fan-out is one pending entry** in the header alert: `sending to N agents… k/N`, plus bytes for attachments. It shows after the transient notice and the transfers, like a single send's entry.
5. **Outcomes.** Each recipient ends in one of four outcomes:
   - **accepted;**
   - **failed:** refused, or an error before the request was written;
   - **cancelled;**
   - **unknown:** the request was written, but the acknowledgement was lost (`SEND_UNKNOWN`).

   - **The notice** counts them, `Sent to A agents (L local, R remote)`, adding `F failed`, `C cancelled` and `U unknown — check <first>…` when there are any.
   - **A retry** of the same draft resends only to failed and cancelled recipients. Unknown recipients are never resent, since that could deliver twice. An edited draft goes to everyone, as today.
   - **The dialog** closes only once no recipient is failed or cancelled. Until then it stays open with its draft, choice and ledger, or comes back with them when the path dialog had replaced it.
   - **The same comeback applies to a single local send,** so local now matches a remote send's existing behavior. This closes the recorded path-dialog gap for the `s` dialog. The answer dialog's case stays open.
6. **Esc and pending fan-outs.** While a fan-out is pending, Esc on any row cancels its unwritten remainder: the queued recipients and the in-flight ones not yet fully written. The written ones show `Cannot cancel: waiting for <peer> to confirm`. A single pending send for the selected row, and a selected receipt (Ctrl-T), still come first, as SPEC §20.5 orders them today. SPEC §20.5 records the new rule.
7. **`[Send Esc]` on a remote agent.** It reaches the remote agent through a new peer op. The host resolves the registered repo and the exact active agent and sends Escape to its tmux session, as the local `[Send Esc]` does. It follows the op rules in the ground rules.

**Must stay the same:**
- a single-target send, local or remote, apart from the path-dialog comeback in item 5;
- every dialog and notice the selector does not touch;
- the coordinators' `s` dialogs.

**Tests:**
- each choice on a local and a remote row, including recipients hidden by V or Favorites;
- the same bare id in two repos and on two machines;
- an empty set;
- the denial refusing All with zero sends while Local still works;
- the attachment picker: local-only, remote-only and mixed recipients, `/tmp`, relative paths with and without a checkout, and a cancel with zero deliveries;
- several recipients on one peer: queued one at a time, a `busy` retry, and contention with another transfer;
- the outcomes together: a local success, a remote failure, and an acknowledgement lost after FIN (unknown). Retry resends only the failed one;
- Esc on a fan-out started from a local row and from a remote row, before and after writes;
- the dialog coming back after a cancelled or failed local send behind the path dialog;
- the dropdown's keyboard and rendering: Tab order, opening, committing, Esc to collapse, Ctrl-A, and frozen while in flight;
- remote `[Send Esc]`, including wrong repo, unknown agent and revoked pairing.

**Done when:** the selector works as described. SPEC §20.5 (the `s` dialog, fan-out, Esc) and §20.4 (the Esc op and what it discloses) are updated, and the checks pass.

## Found during implementation

These gaps came up while phases ran. Each is outside its phase's scope, so it is recorded here rather than fixed silently.

**Fixed in a phase**
- **The attach state after `C` (Phase 2).** It was checked only on selection, so `C` on an already-selected detached row never showed `[opened in terminal]`. This was true locally as well as remotely. After `C`, the dashboard now watches the attach state while the row stays selected, for local and remote agents alike.
- **Path dialog over a local `s` send (Phase 12).** The local path dialog closed the frozen `s` dialog it replaced, so a send that failed after it left no dialog to retry from. It now puts the `s` dialog back when it closes, as a remote send's does, for a single local send (the repo coordinator's `s` dialog included, since it sends the same way) and for a fan-out. The answer dialog's case stays open (below).
- **Running-only filter (Phase 11).** It kept a stopped local manager that has a live descendant, but hid a stopped remote one (Phase 4 report). One predicate now keeps both.
- **Shared repo header (Phase 11).** It took `hasAgents` from the remote rows that show, but its running and non-stopped flags were local-only (Phase 4 report). All three now count the shown remote rows.
- **Vanishing local agents (Phase 11).** Members of a local manager cycle, a self-managed agent, and the children of a local repo coordinator never reached the local flat list, contradicting SPEC §20.5 (Phase 4 report). Adam: fix the tree. One nesting rule (`nestByManager`) now serves local and remote agents.
- **Descendant walk on disk (Phase 11).** `getDescendantsRecursive`, behind nuke and reassign, followed `meta.manager` with no guard, so a cycle member or a self-managed agent would have made `!` or `r` recurse forever once the tree let them be selected. It now lists each agent once.
- **A remote agent's full-width title (Phase 8).** A remote agent's QUESTIONS title named no agent, where a local agent's names its id. Phase 8 made DIFF, DENIALS and ERRORS full width on a remote agent too, so the title now names the remote agent as its split title does, in every full-width mode and in TREE.
- **`o`'s host git had no bounds (Phase 10).** `captureAgentDiff` ran `git merge-base` and `git diff --binary` through `Bun.$` and `execFile`: no deadline, no process group, not stopped by a disconnect, no admission slot, and it did not skip an agent with a broken record. Both bases (`o` and the new `O`) now run on the right-pane reads' bounded runner, under one 50 s deadline and a shared slot.
- **A remote snapshot's work on the host (Phase 10 review round 1).** State detection, the word wrap, the reply's cleaning and the writes ran synchronously after the bounded capture, outside its deadline: about 384 ms at width 80 and 1.05 s at width 1 on an 8 MiB capture. The writes also went on after a disconnect or a revoked pairing, and an open could block forever on a FIFO. Now:
  - the processing runs as paced steps (`src/cooperative.ts`) in 10 ms slices; the longest stretch measured at 8 MiB is about 42 ms. Review round 3 added the tab expansion, which had stayed one call (about 80–185 ms on an 8 MiB tab-heavy capture) and now runs 64 Ki units at a time (about 11 ms at most);
  - one deadline and the connection's signal cover each op from its start to its publish (the note op has its own 10 s deadline);
  - every file is written to an exclusively created staging name and published by rename after a final pairing and cancellation check, so a stop writes nothing and no existing file is ever opened;
  - the width floor is 17, the narrowest center pane a dashboard draws.
- **`r`'s candidates read on the host (Phase 10 review round 2).** `reassign-candidates` took no admission slot, and the picker's rule walked every candidate's whole manager chain, finding a hand-built agent's manager by scanning the list: about 166–375 ms on a 4,000–4,096-agent chain. It now takes a right-pane slot (`busy, try again` past either cap), and the rule looks up each manager at most once per run. The local picker shares the rule, so it is faster too, with the same output.
- **The `agent-diff` reply's hashing (Phase 10 review round 2).** Both patches, up to 64 MiB each, were hashed synchronously after the capture: about 59–70 ms for `O`. They are now hashed in 1 MiB parts under the snapshot's `Pacer`, and a disconnect stops the hashing at its next yield. The reply's bytes are unchanged. The capture's deadline does not cover the hashing, which starts no process and is bounded by the patch caps.
- **A Phase 9 probe test assumed an order (Phase 10 review round 2).** `service.test.ts` "ib watch answers a peer's agent-probe with its readProbe, under the same slots" expected two concurrent probes to reach the reader in the order sent, and failed about 1 run in 15 alone. It now compares them without their order. Review round 3 found the same in its snapshot twin, "ib watch answers a peer's agent-snapshot and its note with its providers" (3 failures in 39 runs), which now compares the two snapshots without their order and the note after them.
- **`wordWrapLines` threw on a huge reflowed block (Phase 10 review round 1).** A reflowed table or line of hundreds of thousands of rows (an 8 MiB table wrapped narrow) overflowed the call stack in one `push(...rows)`, so a local `S` of such a pane failed too. Rows are now appended in runs; the rows are the same wherever it did not throw.

**Open: parity gaps (remote differs from local)**
- **Path dialog over a local answer.** The local path dialog (`Copy paths to /tmp:`) replaces the frozen answer dialog and closes it. Once it is confirmed, a failed send or acknowledge leaves no dialog to retry from, only the notice. A remote send's path dialog brings back the dialog under it (Phase 5; left as it was, since Phase 5 is a refactor). Phase 12 fixed the same gap for the `s` dialog (above); the answer dialog's case stays open.
- **A thrown acknowledge from `A`.** On a local question it shows `Error: Error: <reason>`; on a peer's question it shows `Acknowledge failed: <reason>`. Phase 5 changed only the answer dialog's text for the same throw (review round 1).
- **A remote-only header's right pane.** Selecting a local repo header switches the right pane to REPO, and the agent modes show the repo summary there. A remote-only header shows `Not available for remote agents` in every mode but TREE, as before Phase 8, which covered remote agents only.
- **Failure notices of the older remote lifecycle keys (Phase 10).** `N`, `!` and `r` on a remote agent end a failure with the local `Nickname failed: <reason>`, `Nuke failed: <reason>` or `Reassign failed: <reason>`. A failed remote `m`, `x`, `P` or `R` still shows `Error: Error: <reason>` (`executeAndRefresh` catching the thrown request), where the local key shows `Merge failed: <reason>`, `Retire failed: <reason>`, `Pause failed: <reason>` or `Resume failed: <reason>`, and a remote success reads `<peer>/<repo>/<id> retired` where the local one reads `Retired <id>`. Phase 10 left those keys as they were.
- **A local agent gone by the time `@` picks it (Phase 10).** `selectAgent`'s false is ignored, so focus, the selection source, the Teams-to-Agents switch and AGENT LOG still change, the old selection stays, and no notice shows. A remote agent that is gone shows `Agent <peer>/<repo>/<id> not found in tree` and changes nothing.

**Open: observed, not changed**
- **AGENT LOG does not follow growth (Phase 8).** Locally it loads on selection change, scroll and resize, not on watcher updates; WATCHDOG LOG and PROXY LOG reload on each update. A remote agent's AGENT LOG follows the same rule, so it loads when the mode first shows for the selection.
- **Broken records on the older peer reads (Phase 8a).** `findAgent` in `src/peers/agent-pane.ts`, which the `agent-pane` and `agent-prompt` ops use, does not skip an agent whose record failed to read, though the `agents` reply does not list one. The Phase 8 reads and the terminal host skip it.
- **No shared admission limit on the older peer reads (Phase 8 review round 4; narrowed in Phase 10).** The four right-pane reads, the probe and, since Phase 10, the `agent-diff` capture of `o` and `O`, the two snapshot ops and `reassign-candidates` (since review round 2) run at most 2 per peer and 4 in total on the host, and the excess gets `busy, try again` (SPEC §20.4 "Agent right-pane reads"). The older reads `agent-pane` and `agent-prompt` have no such limit: `serveRequest` frees the header-reader slot before the answer, so the eight header reads bound only the requests being read, not the captures and prompt reads running. A peer sending requests directly can have any number of them running at once.
- **No host admission limit on lifecycle actions (Phase 10 review round 1).** The `lifecycle` op has no admission limit on the host for any of its actions: merge, retire, pause, resume, rehire, and Phase 10's nickname, nuke and reassign. So a paired machine can start any number at once. Each action runs to completion once accepted, as the local command does (SPEC §20.4 "Remote lifecycle commands"). Adding a limit would change the existing actions, so Phase 10 left it out.
- **`O` and `S` share the slots but not the agent's read queue (Phase 10).** Like `o`, they are not in the per-agent queue that orders a remote agent's right-pane reads and probe (`S` is a pending command, `O` is not). While one runs, that agent's next read or probe can get `busy, try again` and is skipped as such a refusal is; a snapshot sent while two reads of the same machine run can be refused the same way, and pressing `S` again works.
- **The `@` jump lists remote agents only (Phase 10).** Remote-only repo headers and peer coordinators are not in its list, since the plan named agents; select them with `j`/`k`.
- **A remote snapshot note over the request cap is lost (Phase 10).** The note dialog closes on submit, as locally, and a note whose request is over 4,096 bytes is refused before anything is sent (`Note save error: Note too long: its request is over 4096 bytes`), so its text is gone.
- **What a remote snapshot still holds the event loop for (Phase 10 review rounds 1 and 2).** The snapshot's processing is paced (Fixed above) between lines, table rows and slices of long lines, but some units are processed whole:
  - state detection, about 30 ms on one 8 MiB line;
  - one grapheme, however many combining marks it has: about 100–175 ms for "a" plus four million marks (round 2);
  - a table's structure scan, one pass per row: about 140 ms for a borderless-table line hundreds of thousands of columns wide, and about 245 ms for a 7 MB borderless table (round 2);
  - garbage-collection pauses.

  Such content comes from the host's own agent's pane, not from the peer, which can only ask for a snapshot of what is there; the host's own live pane pays the same cost wrapping it. Round 2 declined splitting these units, and SPEC §20.4 "Remote snapshots" states the limit.
- **A file-system call that hangs holds the snapshot's slot (Phase 10 review round 1).** The staged writes cannot block on a FIFO, but a file-system call that hangs for another reason holds its right-pane slot until it returns.
- **A snapshot folder swapped in a one-call window (Phase 10 review round 2).** Each snapshot folder is walked one component at a time and refused when a component is a symlink or not a directory, again before the renames. But Node and Bun have no `mkdirat`, `openat` or `renameat`, so each `mkdir`, `open` and `rename` resolves its folder's path again. A process that can replace a component exactly between a check and the next call can still get that one call resolved through a link (SPEC §20.4 "Remote snapshots").
- **The pairing re-check after an answer holds its slot (Phase 10 review round 2).** A right-pane op's own pairing checks are raced against its stop (the snapshot ops), but `serveRequest`'s `recheckPairing` after the answer is bounded only by the 60 s IO deadline and the connection, and the op's right-pane slot is released only after it. This holds for every right-pane op, the Phase 8 and 9 reads included.
- **A snapshot publish can stop partway (Phase 10 review round 1).** The renames start only after the final pairing and cancellation check, and a stop no longer interrupts them. A rename that fails after that check (a directory created at a file's path between the check and the rename) leaves the files renamed before it in place.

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
  - `dashboard.test.ts` "a peer start asks which paths to attach";
  - `outbox-path.test.ts` 5 s timeouts (seen 2026-11-27 under load; passes alone with `--timeout 30000`);
  - `attachment-prompt.test.ts`, whose tests wait a fixed 10 ms for the dialog (seen 2026-11-27; fails about 1 run in 250 on the base too).
- **Running the CLI.** Tests that run the CLI use `runIsolatedCli` / `createCliFixture` (AGENTS.md).
