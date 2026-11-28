# Phase 8 working design: right-pane modes on remote agents

Working notes for Phase 8 of [local-remote-agent-sharing-plan.md](local-remote-agent-sharing-plan.md). The plan section is the requirement; this file fixes the shapes 8a and 8b share, so both halves can be built at the same time. The shared types are in `src/peers/agent-reads.ts`, and `PeerService` has one method per read (`fetchAgentDiffText`, `fetchAgentStatus`, `fetchAgentLog`, `fetchAgentDenials`).

## Ops (8a)

Four plain JSON request/reply ops. The log op also answers a size-only read, which the local loaders' stat step needs (see "Why the log op has a size-only read").

| Request | Reply |
|---|---|
| `{"op":"agent-diff-text","repo":"<registry name>","id":"<agent id>"}` | `{"op":"agent-diff-text","text":"<display text>"}` |
| `{"op":"agent-status","repo","id"}` | `{"op":"agent-status","text":"<display text>"}` |
| `{"op":"agent-log","repo","id","file":"agent-log"\|"watchdog-log"\|"proxy-log","window":null}` | `{"op":"agent-log","size":<int>\|null,"window":null}` |
| `{"op":"agent-log","repo","id","file":…,"window":{"rows":<int>,"scrollOffset":<int>,"bufferRows":<int>}}` | `{"op":"agent-log","size":<int>\|null,"window":{"lines":[…],"fileSize":<int>,"atTop":<bool>,"isPlaceholder":<bool>,"fileState":"missing"\|"empty"\|null}}` |
| `{"op":"agent-denials","repo","id"}` | `{"op":"agent-denials","total":<int>,"alerts":<int>,"denials":[{"timestamp","epoch","line"},…]}` |

Every failure is the standard `{"op":"error","reason":"<message>"}`.

**Host (responder).**
- The agent is one the `agents` reply lists (`toRemoteAgents`: readable record, not the system coordinator), found in the watcher's `lastDetectedAgents` by exact id and by registry repo name ignoring case. Anything else is refused with one message for wrong repo and unknown agent alike.
- DIFF text is exactly what `loadDiff` shows before colouring: `diffAgent(agent)`, then `stdout || stderr || "(no output)"`. STATUS is the same with `statusAgent`. Neither throws for a git failure: like the local pane, the host shows the command's stderr.
- The log op maps `file` to its file name with `PEER_LOG_FILE_NAMES` (own keys only, so `constructor` or `../agent.log` is refused). `size` is `statAgentFileSize`; `window` is `readAgentFileWindow(agent, fileName, window)` when asked for, else null. Each window input is an integer inside `PEER_LOG_WINDOW_LIMITS`, or the request is refused.
- DENIALS is `parseDenials` over the whole `agent.log` (`readAgentLog`), so a denial older than any window counts. `total` is every entry, `alerts` the `[SandboxCollector]` ones (the regex the local header uses), `denials` the newest `MAX_PEER_DENIALS` entries in log order.
- Text is cleaned on the host too, before it is measured (`cleanLines`: line breaks kept, tabs expanded, every other control and format character dropped; each log and denial line the same way), so the byte cap is measured on what crosses.
- Caps: every reply is at most `PEER_MAX_REPLY_BYTES` encoded. DIFF and STATUS keep their leading lines (both panes are top-anchored) and, when cut, end with the line `── cut at the 1048576-byte reply limit ──`. A window drops its oldest lines (it is bottom-anchored) and then reports `atTop: false`; a window whose newest line alone does not fit becomes the `<file> line too long to window` placeholder (`isPlaceholder: true`, `fileState: null`). Denials drop their oldest entries until the reply fits.
- Each entry sets `recheckPairing` and `errorReason: cleanRemoteText`.

**Dialer.** `requestAgentDiffText`, `requestAgentStatus`, `requestAgentLog`, `requestAgentDenials` in `peer-link.ts`, each through `decodeReply` with a typed parser: every field required with its type (`size` an integer ≥ 0 or null; `window` null exactly when the request's was; `fileState` one of the three values; `0 ≤ alerts ≤ total`, at most `min(total, MAX_PEER_DENIALS)` entries, `epoch` finite); text cleaned again with `cleanLines`. Timeouts: 30 s for DIFF and STATUS (they run git), 15 s for the log and denials reads. `PeerService.fetch…` applies the startup caller decision (throws `remoteStartDenial`), then `Machine is no longer paired`, then `Machine is disconnected`, as `fetchAgentPrompt` does.

**Wiring.** Providers in `PeerResponderDeps` and `PeerServiceDeps`; `startDashboard` gives them `dashboard.watcher?.lastDetectedAgents`, next to `captureDiff` and `readPrompt`.

### Why the log op has a size-only read

`loadTailLog` and `loadDenials` stat their file first and read only when the cached window no longer covers the view or the file changed size (`logCacheCovers`, `loadedDenialsLog`). The dashboard calls them on every watcher update (every 2 s) while WATCHDOG LOG, PROXY LOG or DENIALS shows. Matching that rule remotely needs a cheap size read: without it every update would move a whole window, or a whole denial list, across the link.

## Presentation (8b)

- **One loader, two readers.** `loadDiff`, `loadStatus`, `loadTailLog` and `loadDenials` run against a `PaneReader` (key, `diff()`, `status()`, `fileSize(mode)`, `readWindow(mode, opts)`, `denials()`), not an `Agent`. `localPaneReader(agent)` wraps today's calls, so a local load does exactly what it did; the existing exported signatures stay as wrappers. The remote reader wraps the `PeerService.fetch…` methods. No local loader is given a remote target and no `Agent` is built from a remote row (plan ground rules).
- **Selection.** `PaneCtx` gets the selection's reader: a local agent's, a remote agent's, or null. While a dialog is open or the expanded tree shows, a remote agent has no reader, so nothing is read; closing the dialog triggers the load again.
- **One read at a time.** The remote reader runs one request at a time per agent; a load that arrives while one is running waits for it.
- **Failures.** DIFF and STATUS keep the local `Error loading diff: …` / `Error loading status: …`. A log or denials read that fails keeps what the mode shows; with nothing shown yet the mode shows the reason in red (RemotePrompt's rule). The caller decision's denial is such a failure.
- **Layout.** The full-width modes (`FULL_WIDTH_MODES`: DIFF, DENIALS, ERRORS, QUESTIONS) leave the split on a remote agent as QUESTIONS already does: the normal full-width pane, the capture's read paused, `;`/`l` scrolling the right pane. The split modes (the three logs, INITIAL PROMPT, STATUS) draw the right pane beside the capture, and `;`/`l` scroll both as locally.
- **ERRORS** is this dashboard's own list. On a remote agent it shows that list, and its keys (`c` clear errors, Enter kill orphans) act as on a local row; they act on this dashboard, not on the row.
- **Unchanged.** Local modes; a peer coordinator's fixed view; a remote-only header's right pane.
