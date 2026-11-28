# Sharing code between local and remote agents

Status: analysis only, 2026-11-26. No code was changed. Line counts are approximate.

## Summary

- **The machine that hosts an agent already shares well.** When a peer asks for a pane, prompt, diff, merge, retire, resume or pause, the host answers with the same functions its own dashboard and CLI use. The duplication is in `ib watch` on the machine that *views* a remote agent.
- **The cause is structural.** A remote row is its own selection kind, so no code that reads a local `Agent` from the selection is ever handed a remote one[^1][^2]. That is a deliberate safety boundary: "Local tmux, git and right-pane loaders receive no remote target"[^3]. As a side effect, every dashboard feature that reads `Agent` needs a second, remote path. Since 2026-11-15, 67 commits mention remote agents, peer coordinators or remote rows, or say "as on a local" / "like a local"[^4]. The scroll indicator that just merged is one of them[^5].
- **The largest cheap win is one capture-pane view.** Four panes each render a captured terminal (local agent, system coordinator, per-repo coordinator, remote agent or peer coordinator). Their scrollback, chrome slicing and capture sizing come from three separate implementations. With one shared view, the remote scroll indicator would have needed no new code.
- **The largest structural win is an agent handle plus an action table.** Each action would be one handler calling `handle.retire()` (or similar), instead of an `if (remote)` branch at the top of each handler, a hand-kept key allowlist, and hand-built footer strings. The safety boundary stays: handlers would receive a handle, never a raw `Agent` or `RemoteEntry`.

## What already shares well (keep these patterns)

1. **The host answers with local code.** `captureAgentPane` captures through `captureLiveDisplayPane`, the same tmux helper module the dashboard poller uses[^6]. `readAgentPromptText` wraps `readAgentPrompt`[^7]. The peer service's dependencies are the same functions the local paths call: lifecycle, questions and spawn come from `ib-commands`, and permissions from `agent-permissions`[^8]. `acceptRemoteLifecycle` resolves the agent with `resolveAgentTarget`, then calls the same `mergeAgent`, `retireAgent`, `resumeAgent` and `pauseAgent` the local dashboard calls[^9].
2. **Confirm dialogs are shared.** `handleRetire`, `handlePause` and `handleMerge` branch on a remote row at the top, then feed both paths into the same `retireDialog`, `pauseDialog` and `mergeDialog`[^10].
3. **A remote diff becomes a local one.** `openDiffTool` fetches the patch, `prepareDiffCopy` turns it into a temporary local clone, and the same `launchDiffTool` opens it[^11]. Converting a remote resource into a local-shaped one and reusing the local presenter is the best pattern in this area.
4. **The CLI resolves targets in one place.** `routeQualifiedLifecycle` uses the same `resolveAgentTarget` and hands only real remote addresses to the peer outbox[^12].

## Duplication inventory

### 1. Capture panes: four renderers, three scrollback implementations

| Pane | Component | Fed by |
|---|---|---|
| Local agent, center | `TmuxPaneComponent` | `tmuxPoller` |
| System coordinator | `TmuxPaneComponent` (agentless) | `coordinatorPoller` |
| Per-repo coordinator (REPO mode) | fields on `RightPaneComponent` | `repoCoordinatorPoller` |
| Remote agent / peer coordinator | `RemotePane` | its own 2 s loop |

Each of the three implementations repeats the same steps:

- **Scroll window and indicator.** Each clamps the scroll offset, gives up one row when scrolled back, slices from the bottom, and draws `── ↓ N lines below ──`[^13][^14][^15].
- **Chrome slicing.** Each memoizes `computeChromeSlice` on its own raw text, and each truncates the status lines with `closeOsc8(truncateToWidth(line, width, ""))`[^16].
- **Capture size.** `max(200, height + scrollBack + 10)` appears three times in `DashboardComponent.render`[^17]. `RemotePane.poll` uses the same formula through `clampPaneLines`[^18].
- **Polling.** `TmuxPoller` runs at 1 s, drops stale results and skips unchanged output[^19]. `RemotePane` does the same at 2 s, plus one read per peer[^20]. Locally, polling and view are separate objects; `RemotePane` combines them in one class.
- **Sanitizing.** The wire's `sanitizePane` applies `linkifyMessageUrls(keepAllowedLinks(expandTabs(…)))`[^21], the same chain `TmuxPoller.poll` applies to a local capture[^19].
- **Composition.** `render()` builds "capture + input field + status lines" separately for the system coordinator, remote rows (`renderRemotePanes`) and the local split, which patches input lines over the split's last rows[^22].

**The copies have already drifted.**

- The per-repo coordinator trims trailing blank lines and pads at the top. The other two pad at the bottom (`padLines` appends)[^14][^23].
- The local panes clamp the stored `scrollBack`. `RemotePane` keeps the requested offset and clamps only what it shows, so scrolling back can ask the peer for more history[^13][^15].
- `docs/implementation-notes.md` says the per-repo coordinator pane "never did chrome detection"[^24]. It has trimmed chrome when its input field shows since 2026-07-03[^25][^14].

### 2. Turning a model into a CLI: seven functions in five places

`metadataCli` exists[^26] and `RemotePane` uses it. Elsewhere the same decision is made by `isCodexAgent` / `isAgyAgent` in dashboard.ts[^27], `RightPaneComponent.isRepoCoordinatorCodex` / `isRepoCoordinatorAgy`[^28], and two identical private `classifyAgentCli` copies, one in agent-actions.ts and one in watchdog.ts[^29][^30]. Each of these wraps `parseModel` in a try/catch that falls back to Claude. `metadataCli(model) ?? "claude"` gives the same answer: `parseModel` throws on a bare name or an unknown CLI[^50], and `metadataCli` maps bare names to Claude and unparseable models to `undefined`[^26].

### 3. The tree: two forest builders, two connector algorithms, joined by a string patch

- **Local rows.** `buildAgentTree` nests by manager and sorts siblings by `created_epoch`; `flattenAgentTree` draws connectors[^31]. Under a filter, `recomputeConnectorsForVisible` walks manager chains past hidden agents (with a cycle guard) and draws them again[^32].
- **Remote rows.** `machineForest` builds roots and child lists (handling cycles), `appendTrees` linearizes them, and `visibleRemoteAgents` filters and draws connectors with a separate algorithm[^33].
- **The join.** `inSpawnOrder` interleaves the two outputs. `buildVisibleList` then rewrites connector strings (`replace(/^└/, "├").replace(/^    /, "│   ")`) so local and remote roots share one branch[^34].

### 4. Row formatting and the info panel

- **Row highlighting.** `formatAgentRow` and `formatCoordinatorRow` inline the same reverse-video code as the `highlightRow` helper three functions below them[^35].
- **Remote rows show less.** `formatRemoteAgentRow` draws name and state only: no icon, age, model or summary[^36]. That matches SPEC §20.5 ("with their nickname or id and state")[^37]. The wire already carries `createdEpoch`, `model` and `agentType`[^38], and a local row's age is just `computeAge(meta.created_epoch)`[^39]. A shared row formatter could show age and the type icon with no protocol change. That would change the spec, though, so it is a product decision.
- **The info panel has two renderers.** `renderAgentInfo` and `renderRemoteInfo` are separate, and the remote one omits Model[^40] although it is on the wire. The SPEC lists exactly the remote fields shown[^41].

### 5. Action flows

- **Answering a question.** `handleAnswerQuestion` and `answerPeerQuestion` are each about 50 lines of the same state machine: frozen while in flight, keep the draft on failure, never resend an accepted answer, retry only the acknowledge. They differ in the send call, the acknowledge call and the remote cancel note[^42].
- **Sending.** `handleSend` (single target) and `handleSendToRemote` open the same textarea dialog with different submit paths[^43]. On the local side, the "stage attachments, `sendStagedMessage`, set notice" block is identical in `inputField.onSubmit` and `repoCoordinatorInputField.onSubmit`[^44], and `handleSend` makes the same calls again[^43].
- **Pending commands.** `runRemoteRowCommand` and `runRemotePermissions` repeat the same bookkeeping: service check, denial check, label, already-pending check, set, render, clear in `finally`[^45].

### 6. The read-only guard, footer and help are three hand-synced lists

- **The guard** is `isRemoteAllowedKey`, a key allowlist, plus special cases in `refuseOnRemoteRow`[^46].
- **The footer** has a remote branch built from conditional string pieces[^47]. Its doc comment says the footer hints "list these keys", which is only true if someone keeps them in step by hand[^46].
- **Help** is one static list[^48].

Each newly enabled remote action means editing the guard, the footer, the handler's remote branch and the spec. Enabling `P` on remote agents touched 9 files: README, SPEC, the remote lifecycle and peer service, agent-actions, dashboard.ts, and three test files[^49].

## Recommendations

Ordered by value for the risk. Each tier stands on its own.

### Tier 1: mechanical extractions, low risk

1. **One capture view.** A `CaptureView` would hold the raw text, the CLI, the chrome-slice and wrap caches, and the scroll offset. It would expose `transcript(width, height)` (window, scroll indicator, optional error line) and `statusLines(width)`, plus a shared `captureLineBudget(height, scrollBack)`. `TmuxPaneComponent`, the per-repo coordinator section and `RemotePane` would all render through it, each keeping its own placeholder states (no session / attached / stopped locally; denial and error line remotely). This retires inventory item 1 and the pane-side helpers in item 2. The drift listed under item 1 needs a decision before merging (see Decisions).
2. **One model→CLI helper.** Replace the six other functions with `metadataCli(model) ?? "claude"`.
3. **Use `highlightRow` everywhere**, and fold the two identical local send blocks into one `sendToLocalAgent(agent, text)`.
4. **Fix the stale implementation note** about per-repo coordinator chrome[^24].

### Tier 2: share flows through small injected functions, medium risk

5. **One answer-question flow** taking `{ label, send(text, controls), acknowledge() }`. Local `send` ignores `controls`; remote `send` uses them for cancel and "waiting for <peer> to confirm".
6. **One send dialog** taking `{ label, send, sendAll?, sendEsc? }`. Remote leaves the optional parts out, which already matches the spec (no send-to-all, no [Send Esc]).
7. **A `withPending(label, text, fn)` helper** for the two pending-command methods.
8. **A `PeerPanePoller`** with `TmuxPoller`'s interface (`setTarget`, `setLines`, `onOutput`, `onError`), so `RemotePane` keeps only rendering, which by then goes through `CaptureView`.

### Tier 3: structural, larger and best done in stages

9. **Agent handle plus action table.**
   - `AgentHandle` exposes `label`, `capabilities` and methods (`capture`, `prompt`, `diffCwd`, `merge`, `retire`, `pause`, `resume`, `permissions`, `send`, `acknowledge`, `openTerminal`).
   - `LocalAgentHandle` wraps `Agent` plus `ib-commands`. `RemoteAgentHandle` wraps `RemoteEntry` plus `PeerService`.
   - One table maps each key to its capability, handler, footer hint and help row. The guard becomes "refuse unless the selected handle has the capability". That keeps today's default-deny, and the footer and help are generated from the same table.
   - Handlers never see an `Agent` or `RemoteEntry`, so the type boundary in [^1] survives. It just moves from the selection into the handle.
10. **One tree builder.** Build one forest per repo over a common node (`key`, `managerKey`, `createdEpoch`, `state`, row payload), apply one filter predicate, and draw connectors once. This replaces `recomputeConnectorsForVisible`, `visibleRemoteAgents` and the post-hoc connector rewrite. The node fields are already the `RemoteAgent` wire fields[^38], which `toRemoteAgents` projects from any local `Agent`.
11. **One info-panel field list**, with local-only sections (process lights, git, sandbox, paths) and a remote-only Machine line.

### Keep separate

- **The wire boundary:** `cleanRemoteText`, `sanitizePane`, and parsing and validating every reply. Peer text must keep passing through these explicitly.
- **The host responder.** It already reuses local code.
- **What the network adds:** transfer progress, cancel-until-written, the startup caller denial, and the attachment-transfer dialog. These become optional parts of the handle API, not shared code.

## Decisions needed before Tier 1 item 1

- **Scroll clamping.** Should every pane keep the requested offset and clamp only what it shows (the remote behavior, which can grow the capture), or clamp the stored offset (local)?
- **Pinning.** Should the per-repo coordinator stay bottom-pinned with trailing blanks trimmed, or match the other panes?
- **Remote rows and info panel.** Should they show age, icon and model now that a shared renderer would make that free? This is a SPEC §20.5 change[^37][^41].

## Cross-cutting checklist (AGENTS.md)

1. **Agent functionality:** not affected. No meta.json or lifecycle change.
2. **Hooks:** not affected.
3. **Watchdog:** only Tier 1 item 2, replacing watchdog.ts's private `classifyAgentCli` with `metadataCli(model) ?? "claude"`. The result is the same for every input.
4. **`ib watch`:** everything else lives here. Tier 1 should not change what is displayed, except for whichever drift decisions above are taken.

## Limitations

- Not read in detail: `teams-tree.ts`, `system-dashboard.ts`, the Telegram paths, and peer-internal duplication. For example, `serveRequest` repeats its "re-check pairing after an async capture" block for each op. That last one is not a local-versus-remote issue.
- No measurement of which `dashboard.test.ts` tests would need to change. Tier 1 should be test-neutral apart from the drift decisions. Tier 3 would move many tests from key-level to handle-level.
- The commit count comes from a message grep[^4]. Some of the 67 are infrastructure, for example "Validate remote agent snapshots against the publishing lock generation", not ports of local features.

[^1]: [Selection type: `{ kind: "remote"; entry: RemoteEntry }`](../../src/tui/selection.ts:Selection)
[^2]: [AgentTreeComponent.selection: "A remote row is its own selection kind, never `agent`"](../../src/tui/agent-tree.ts:AgentTreeComponent.selection)
[^3]: [SPEC.md §20.5, Remote selection](../../SPEC.md:3929-3929)
[^4]: Query: `git rev-list --count --no-merges -i -E --grep="remote agent|peer coordinator|remote row|as on a local|as for a local|like a local|local agent's" --since=2026-11-15 HEAD` → 67, run 2026-11-26 on `agent/peer-and-local-share` at db25f200
[^5]: [Commit f03e1c29 (2026-11-26), "Show "N lines below" when scrolling a peer agent's pane", changes RemotePane.render](../../src/tui/remote-pane.ts:RemotePane.render)
[^6]: [captureAgentPane calls captureLiveDisplayPane](../../src/peers/agent-pane.ts:captureAgentPane)
[^7]: [readAgentPromptText wraps readAgentPrompt](../../src/peers/agent-pane.ts:readAgentPromptText)
[^8]: [defaultPeerServiceDeps wires remoteLifecycle, remoteQuestions, remotePermissions, remoteSpawn from ib-commands](../../src/peers/service.ts:defaultPeerServiceDeps)
[^9]: [acceptRemoteLifecycle](../../src/peers/remote-lifecycle.ts:acceptRemoteLifecycle)
[^10]: [handleRetire / handlePause / handleMerge and retireDialog / pauseDialog / mergeDialog](../../src/tui/agent-actions.ts:handleMerge)
[^11]: [openDiffTool remote branch → prepareDiffCopy → launchDiffTool](../../src/tui/agent-actions.ts:openDiffTool); [prepareDiffCopy](../../src/peers/agent-diff.ts:prepareDiffCopy)
[^12]: [routeQualifiedLifecycle](../../src/peers/cli-lifecycle.ts:routeQualifiedLifecycle)
[^13]: [TmuxPaneComponent.render: clamp, slice, indicator](../../src/tui/dashboard.ts:TmuxPaneComponent.render)
[^14]: [RightPaneComponent.renderRepoCoordinatorSection: trailing-blank trim, clamp, indicator, bottom-pin, trimChrome](../../src/tui/pane-manager.ts:RightPaneComponent.renderRepoCoordinatorSection)
[^15]: [RemotePane.render: maxVisibleOffset, indicator, error line](../../src/tui/remote-pane.ts:RemotePane.render)
[^16]: [TmuxPaneComponent.chromeSlice / parseStatusLines](../../src/tui/dashboard.ts:TmuxPaneComponent.chromeSlice); [RightPaneComponent.repoCoordinatorChromeSlice](../../src/tui/pane-manager.ts:RightPaneComponent.repoCoordinatorChromeSlice); [RemotePane.slice / statusLines](../../src/tui/remote-pane.ts:RemotePane.statusLines)
[^17]: [DashboardComponent.render: setLines on coordinatorPoller, tmuxPoller, repoCoordinatorPoller](../../src/tui/dashboard.ts:DashboardComponent.render)
[^18]: [RemotePane.poll](../../src/tui/remote-pane.ts:RemotePane.poll); [clampPaneLines](../../src/peers/peer-link.ts:clampPaneLines)
[^19]: [TmuxPoller.poll / start](../../src/tmux-poller.ts:TmuxPoller.poll)
[^20]: [RemotePane.select / poll](../../src/tui/remote-pane.ts:RemotePane.select)
[^21]: [sanitizePane](../../src/peers/peer-link.ts:sanitizePane)
[^22]: [DashboardComponent.render remote and split branches](../../src/tui/dashboard.ts:DashboardComponent.render); [renderRemotePanes](../../src/tui/dashboard.ts:renderRemotePanes)
[^23]: [padLines appends at the bottom](../../src/tui/wrap.ts:padLines)
[^24]: [Implementation notes, pinned tmux width entry: "never did chrome detection"](../implementation-notes.md:49-49)
[^25]: Commit 5ce50fc7 (2026-07-03), "Fix review round 1: separator collapse, repo-coordinator chrome, empty-flatList migration", found with `git log -S "trimChrome = false" -- src/tui/pane-manager.ts`
[^26]: [metadataCli](../../src/agent-cli.ts:metadataCli)
[^27]: [isCodexAgent / isAgyAgent](../../src/tui/dashboard.ts:isCodexAgent)
[^28]: [RightPaneComponent.isRepoCoordinatorCodex / isRepoCoordinatorAgy](../../src/tui/pane-manager.ts:RightPaneComponent.isRepoCoordinatorCodex)
[^29]: [classifyAgentCli in agent-actions.ts](../../src/tui/agent-actions.ts:classifyAgentCli)
[^30]: [classifyAgentCli in watchdog.ts](../../src/watchdog.ts:classifyAgentCli)
[^31]: [buildAgentTree](../../src/agents.ts:buildAgentTree); [flattenAgentTree](../../src/agents.ts:flattenAgentTree)
[^32]: [recomputeConnectorsForVisible](../../src/tui/agent-tree.ts:recomputeConnectorsForVisible)
[^33]: [machineForest / appendTrees / visibleRemoteAgents](../../src/tui/peer-repos.ts:visibleRemoteAgents)
[^34]: [inSpawnOrder](../../src/tui/agent-tree.ts:inSpawnOrder); [AgentTreeComponent.buildVisibleList connector rewrite](../../src/tui/agent-tree.ts:AgentTreeComponent.buildVisibleList)
[^35]: [formatAgentRow / formatCoordinatorRow / highlightRow](../../src/tui/agent-tree.ts:highlightRow)
[^36]: [formatRemoteAgentRow](../../src/tui/agent-tree.ts:formatRemoteAgentRow)
[^37]: [SPEC.md §20.5, Rows and navigation](../../SPEC.md:3919-3919)
[^38]: [RemoteAgent interface and toRemoteAgents](../../src/peers/peer-link.ts:RemoteAgent)
[^39]: [readAgentsFromDir sets age: computeAge(meta.created_epoch)](../../src/agents.ts:readAgentsFromDir)
[^40]: [InfoPanelComponent.renderAgentInfo / renderRemoteInfo](../../src/tui/info-panel.ts:InfoPanelComponent.renderRemoteInfo)
[^41]: [SPEC.md §20.5, Remote selection: the remote info panel's fields](../../SPEC.md:3929-3929)
[^42]: [handleAnswerQuestion / answerPeerQuestion](../../src/tui/agent-actions.ts:answerPeerQuestion)
[^43]: [handleSend / handleSendToRemote](../../src/tui/agent-actions.ts:handleSendToRemote)
[^44]: [DashboardComponent constructor: inputField.onSubmit and repoCoordinatorInputField.onSubmit](../../src/tui/dashboard.ts:DashboardComponent.constructor)
[^45]: [DashboardComponent.runRemoteRowCommand / runRemotePermissions](../../src/tui/dashboard.ts:DashboardComponent.runRemotePermissions)
[^46]: [isRemoteAllowedKey and its doc comment](../../src/tui/dashboard.ts:isRemoteAllowedKey); [DashboardComponent.refuseOnRemoteRow](../../src/tui/dashboard.ts:DashboardComponent.refuseOnRemoteRow)
[^47]: [StatusBarComponent.render remote branch](../../src/tui/dashboard.ts:StatusBarComponent.render)
[^48]: [handleHelp](../../src/tui/agent-actions.ts:handleHelp)
[^49]: Commit 450970b9 (2026-11-25), "Pause remote agents from the dashboard with P": `git show --stat 450970b9` lists README.md, SPEC.md, src/peers/peer-link.test.ts, src/peers/remote-lifecycle.ts, src/peers/service.ts, src/peers/test-remote-lifecycle.ts, src/tui/agent-actions.ts, src/tui/dashboard.test.ts, src/tui/dashboard.ts
[^50]: [parseModel](../../src/agent-cli.ts:parseModel)
