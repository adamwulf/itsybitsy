# Telegram routing — post-merge sanity check

Run through this after merging the Telegram phases to main and rebuilding
the binary. The full unit-test suite (2568 tests) covers the implementation
with mocked `fetch`, but only a live bot can validate the wire format,
the actual coordinator-tmux interaction, and graceful shutdown.

## 1. Build the binary

```sh
bun build --compile --minify --sourcemap --bytecode --format=esm --no-compile-autoload-dotenv --no-compile-autoload-bunfig index.ts --outfile ib
```

Phase 5 added new dynamic imports (`./channels/dispatcher`,
`./channels/access`, `./channels/telegram-client`). Tests run from source,
so they can't catch a missed-bundling failure. If the build fails or the
binary throws "Cannot find module" at runtime, that's the first thing to
fix.

Install the rebuilt binary or put its directory first on `PATH`. Check
`command -v ib` before launching `ib watch` so it uses the rebuild.

## 2. Telegram setup

One-time setup if you don't already have a bot:

1. Message [@BotFather](https://t.me/BotFather) on Telegram, run `/newbot`,
   follow the prompts, save the token it gives you (looks like
   `123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11`).
2. Find your chat ID: from your own Telegram account, send any message to
   your new bot, then visit
   `https://api.telegram.org/bot<TOKEN>/getUpdates` in a browser. Look for
   `chat.id` in the response (a positive integer for 1:1 DMs).

## 3. Configure

Edit `~/.itsybitsy/config.json`:

```json
{
  "channels": {
    "telegram": {
      "bot_token": "<TOKEN_FROM_BOTFATHER>"
    }
  }
}
```

Then allowlist your chat ID:

```sh
ib tgallow <YOUR_CHAT_ID>
```

> **Note**: `ib watch` resolves the chat ID from your most recent inbound
> DM at startup. You must DM the bot at least once and have run
> `ib tgallow <your_chat_id>` before `ib watch`'s Telegram subsystem will
> start. `ib watch` also caches that chat ID on disk for the typing hooks.
> `ib tgsend` hands its message to `ib watch` through the file-drop outbox.

Start `ib watch`. Look at its stderr — you should see no "Telegram
routing disabled" warnings. If you see "Telegram routing disabled:
another poller or webhook is active", another process is polling the bot
(see step 4.8). If you see "Telegram routing disabled: no bot token
configured", the token did not load.

## 4. Smoke tests

Run these in order. Each catches a different failure class — if step N
fails, fix it before moving on.

### 4.1. Outbound (catches token/chat-id misconfiguration)

`ib tgsend` writes to `~/.itsybitsy/channels/telegram/outbox/` and waits
up to 3s for `ib watch` to send the message and write back a result. If
no result appears, the message stays queued in the outbox dir and `ib watch`
sends it automatically: right away once a running `ib watch` can reach
Telegram again, or when the next `ib watch` starts. `ib tgsend` itself does
not know the chat ID and never talks to Telegram — only `ib watch` does.

Make sure `ib watch` is running, then in a separate shell:

```sh
ib tgsend "hello from ib"
```

Expected: prints `ok (message_id <N>)`, and the message arrives in your
Telegram chat from the bot. `<N>` is the Telegram message id of what was just
sent — echoed so the coordinator has the id in its own conversation history and
can correlate a later reaction to it (see §4.9). A long message that gets split
prints `ok (3 parts, message_ids 1584, 1585, 1586)` instead, one id per chunk.

A bare `ok` (or `ok (3 parts)` with no ids) is still a SUCCESS — it means the
send landed but the API response carried no usable `message_id`. Only the
`queued:`/error paths below mean the message did not go out yet.

A line starting with `queued:` (exit 0) means the message is on disk and will
be sent automatically; do NOT resend it by hand, or it arrives twice. The rest
of the line says why it has not gone out:

- `queued: ib watch is not running; it will be sent when ib watch starts` —
  start `ib watch`.
- `queued: Telegram is unreachable (HTTP 502); ib watch will send it
  automatically when the connection recovers` — Telegram or the network is
  failing (the label may also be `errno:...`, e.g. `errno:ETIMEDOUT` for a
  request that got no answer within its timeout).
  `~/.itsybitsy/watch.log` shows one `telegram outbox: send stalled (...)`
  line, then `telegram outbox: send recovered ...` when the queue drains.
  Later messages wait behind the stalled one, so order is kept.
- `queued: ib watch is still connecting to Telegram (...)` — `ib watch` has
  not reached Telegram since it started: its boot is retrying (see step
  4.2's `Telegram connect failed (...); retrying with backoff`).
- `queued: Telegram routing is disabled in this ib watch (...)` — see step
  4.2's "Telegram routing disabled" lines; the message waits for an `ib watch`
  start that boots Telegram.
- `queued: ib watch is connected but Telegram has not confirmed this message
  yet ...` — the send (or one ahead of it) is still in flight: a slow upload,
  a backlog, or a request waiting out its timeout. It goes out in order.

An error (non-zero exit, e.g. `sendMessage failed: Bad Request: chat not
found`) is permanent: Telegram refused this request, and it is not retried.

### 4.2. Inbound, single message (catches dispatcher startup, allowlist,
channel-reminder format)

```sh
ib watch
```

Then text your bot `ping` from your Telegram account.

The system coordinator should receive a message wrapped like:

```
<channel source="telegram" user="<your_username>" ts="...">
ping
</channel>

To reply on Telegram, run `ib tgsend "<your message>"`.
```

If the coordinator doesn't see anything, look at `ib watch`'s stderr for
one of these "Telegram routing disabled" lines (the new three-step boot
emits exactly one and continues running the rest of the dashboard):

- `Telegram routing disabled: no bot token configured` — `bot_token` is
  missing or empty in `~/.itsybitsy/config.json`.
- `Telegram routing disabled: another poller or webhook is active` — a
  webhook is set or another process is polling the same token. See step
  4.8.
- `Telegram routing disabled: bot token rejected (HTTP 401)` /
  `(HTTP 403)` — the token in config is wrong or the bot was deleted.
- `Telegram routing disabled: probe failed (HTTP <status>)` — Telegram
  answered with a 4xx other than 401/403/409/429 (404 usually means a
  malformed token). It is never a 2xx: a 200 whose body was cut short is
  retried (`HTTP 200 (bad body)`), and one cut short by the probe's own
  timeout reads `errno:ETIMEDOUT`.
- A network error, timeout, 429, 5xx or truncated 200 does NOT disable routing: the boot
  retries with backoff (1 s doubling to 60 s) and `~/.itsybitsy/watch.log`
  shows `Telegram connect failed (<reason>); retrying with backoff`, then
  `Telegram connected after Ns` once it gets through. Meanwhile the header
  light is yellow and `?` help shows `Telegram  connecting — <reason> (Ns
  ago)`. If it never connects, check connectivity / DNS to
  `api.telegram.org`.
- `Telegram routing disabled: no recent inbound from an allowlisted
  private chat. DM your bot, then restart ib watch.` — the bot has no
  pending message from a chat that's in your allowlist. DM the bot from
  the chat you ran `ib tgallow` for, then restart `ib watch`.

### 4.3. Multi-line inbound (validates Phase 3-was-dropped assumption)

Text your bot a 3-line message:

```
line one
line two
line three
```

Expected: the coordinator receives ONE turn with the newlines preserved
inside the `<channel>` block. If you see three separate coordinator turns
with `line one`, `line two`, `line three` each as its own turn, then
`tmux send-keys -l` is NOT preserving `\n` after all and we need to bring
back the dropped Phase 3 (`multiline` mode for `sendMessage`). Report the
symptom — easy fix, but a fix.

### 4.4. Burst coalesce

Text 3 messages within ~25s of each other (the long-poll window):

```
hey
quick question
nevermind, figured it out
```

Expected: the coordinator receives ONE turn wrapped like:

```
<channel source="telegram" chat_id="..." user="..." first_ts="..." count="3">
hey
---
quick question
---
nevermind, figured it out
</channel>

To reply on Telegram, run `ib tgsend "<your message>"`.
```

If you see 3 separate coordinator turns instead of one coalesced block,
the burst coalescing didn't fire — possibly the messages arrived in
separate `getUpdates` polls (try sending them faster).

### 4.5. Round-trip

In the coordinator session, run:

```sh
ib tgsend "got it, working on it"
```

Expected: the message arrives in your Telegram chat. The coordinator
already saw your inbound message in step 4.4; this confirms the outbound
path works in the same session.

For a Codex system coordinator, use the updated `ib watch` and press `R`
with the coordinator selected to load the typing hook. Once the coordinator
is ready, send a Telegram prompt asking it to run `ib list` and summarize
the output.
Watch for the bot's typing indicator as inference starts. It refreshes
when the model resumes after the tool. A quick tool call may extend the
same visible indicator, which lasts about five seconds per action.
If replies arrive without typing, check `watch.log` for
`Telegram chat-id cache write failed`.

### 4.6. Attachment fallback

From Telegram, send your bot an image with no caption.

Expected:
- Telegram replies (from your bot) with "Received attachment — text only
  supported."
- The coordinator receives `<channel ...>[user sent photo]</channel>`.

Then send another image WITH a caption (e.g. "what is this?"). Expected:
- The coordinator receives the caption as the body of the channel-reminder
  block (not the bare attachment-notice).
- No "Received attachment" reply — the caption already gave the
  coordinator something to work with.

### 4.7. Graceful shutdown

While `ib watch` is running and a long-poll is in flight, quit it
(`q` from the dashboard, or Ctrl+C).

Expected: process exits within ~1-2s. The AbortController cancels the
in-flight `getUpdates` fetch, the dispatcher loop unwinds, and the TUI
exits. `~/.itsybitsy/channels/telegram/status.json` is removed (a crash
leaves it behind; readers discard it because its `pid` is gone).

If it hangs for more than ~3s, the AbortController plumbing has a bug
that the unit tests didn't catch. Report the symptom.

### 4.8. 409 Conflict (only if you have a way to trigger it)

Start a second poller against the same bot token (e.g. open
`https://api.telegram.org/bot<TOKEN>/getUpdates?timeout=30` in a browser
tab and reload it repeatedly), then `ib watch`.

Expected: `ib watch`'s stderr logs "Telegram routing disabled: another
poller or webhook is active" and the rest of the TUI works normally.
You can still use the dashboard, spawn agents, etc. — just no Telegram
routing.

This is also what you'll see if a stray webhook was left configured on
the bot. To clear a webhook:

```sh
curl https://api.telegram.org/bot<TOKEN>/deleteWebhook
```

### 4.9. Reaction context (the id echo + the text preview)

This is the check that matters for reactions being *actionable* — it is also
the one no automated test can cover, since it needs a real bot and a real
finger on a real emoji.

**Step 1 — outbound reaction.** With `ib watch` running, from the coordinator:

```sh
ib tgsend "Ready to merge — squash first, or keep the history as-is?"
```

Expected: prints `ok (message_id <N>)`. Note `<N>`.

Now react 👍 to that message in Telegram. The coordinator should receive:

```
<channel source="telegram" kind="reaction" user="<you>" ts="..." message_id="<N>">
Reacted 👍 to message <N> (your message): "Ready to merge — squash first, or keep the history as-is?"
</channel>
```

The two things to confirm: the `message_id` matches the `<N>` that `tgsend`
printed, and the quoted text is the message you actually reacted to.

**Step 2 — inbound reaction.** Text your bot something, then react to your own
message. Expected: the same shape, but reading
`Reacted 👍 to message <M> (their own message): "<what you texted>"`.

**Step 3 — the restart gap (the important negative case).** Restart `ib watch`,
then react to a message sent BEFORE the restart. Expected: the block degrades
to exactly the id-only form, with no preview:

```
Reacted 👍 to message <N>
```

This is correct, not a bug — the preview cache is memory-only and dies with the
process. Empty quotes, `(unknown)`, an error, or a missing reaction notice
would all be bugs. The coordinator can still resolve `<N>` from the
`ok (message_id <N>)` it recorded in step 1, which is the whole reason that
echo exists.

**Step 4 — chunking.** Send a message long enough to split
(>4000 chars); `tgsend` prints `ok (2 parts, message_ids <A>, <B>)`. React to
the SECOND bubble. Expected: the preview quotes the second chunk's text, not
the first.

### 4.10. Reply context (swipe-reply with actual text)

Same purpose as 4.9 for typed replies, and the same reason it can't be
automated: the suite's `reply_to_message` fixtures are hand-built from the
documented shape, so only a real swipe on a real client proves Telegram
populates the fields we read. **Three assumptions ride on this step**: that a
real swipe-reply populates `reply_to_message` at all, that `from.is_bot` is
`true` on the bot's own messages (this is what drives "your message" vs "their
own message"), and that a reply to media carries `caption` rather than `text`.

**Step 1 — reply to the coordinator.** From the coordinator:

```sh
ib tgsend "Ready to merge — squash first, or keep the history as-is?"
```

In Telegram, swipe-reply to that message and type `yes, squash it`. Expected:

```
<channel source="telegram" user="<you>" ts="..." message_id="<M>" in_reply_to="<N>">
Replying to (your message): "Ready to merge — squash first, or keep the history as-is?"
yes, squash it
</channel>
```

Confirm three things: `in_reply_to` matches the `<N>` `tgsend` printed, the
quote is the message you swiped on, and it says **(your message)** — if it says
`(their own message)`, the `from.is_bot` assumption is wrong and that is a bug
worth reporting.

**Step 2 — reply to your own message.** Text your bot something, then
swipe-reply to *your own* message. Expected: the same shape reading
`Replying to (their own message): "<what you texted>"`.

**Step 3 — restart, then reply (the case reactions FAIL and replies must not).**
Restart `ib watch`, then swipe-reply to a message sent BEFORE the restart.
Expected: the preview is **still there**, unlike the reaction case in 4.9 step 3
— the replied-to text rides in the update, not the memory cache. A degraded
`Replying to message <N>` here means the embedded text was not read; that is a
bug, not the documented degradation.

**Step 4 — reply to a photo.** Send yourself a photo with a caption, then
swipe-reply to it. Expected: the caption appears as the preview. A photo with NO
caption is expected to degrade to `Replying to message <N>` (nothing to quote) —
that one is correct behavior.

**Step 5 — ordinary message (the negative case).** Type a plain message, no
swipe. Expected: NO `in_reply_to` attribute and NO `Replying to` line — exactly
what you saw in 4.2. Anything extra on an ordinary message is a bug.

## 5. Things to watch in early use

These aren't pre-merge blockers — they're things to keep an eye on as you
use the integration day-to-day.

- **Coordinator session restarts.** If you trigger
  `restartSystemCoordinator` while messages are in flight, the dispatcher
  hits its "retry once after 2s, then reply 'coordinator offline'" path.
  Worth confirming this looks reasonable when it happens.
- **Long polls during sleep/network change.** Close laptop for a minute
  or more → reopen. Within ~5 s of waking, `~/.itsybitsy/watch.log` should
  show `telegram: wake from sleep detected (slept ~Ns); reconnecting`: the
  in-flight poll (or backoff wait) is dropped and a fresh poll starts at
  once, rather than waiting out a 30 s backoff or a 35 s dead-socket
  timeout, and a stalled outbox retries at once too. A DM sent right after
  waking should reach the coordinator within seconds. A plain network
  change without sleep has no wake line: the dead poll times out (≤35 s),
  `telegram: disconnected (...)` and then `telegram: reconnected after Ns`
  appear, one line per unique error class, not one per attempt. While
  reconnecting the header light is yellow and `?` help shows
  `Telegram  reconnecting — <reason> (Ns ago)`.
- **Outbound during an outage.** `ib tgsend` while Telegram is down (or Wi-Fi
  is off) should print `queued: Telegram is unreachable (...)`, and the
  message should arrive on its own once the connection is back — exactly once,
  and before anything sent after it. While the outbox is stalled the header
  light is yellow and `?` help shows `Telegram  reconnecting — <reason> (Ns
  ago); N queued`; the poll loop's recovery retries the stalled message at
  once. A message whose send timed out AFTER Telegram received it can arrive
  twice (`sendMessage` has no idempotency key); that is accepted over losing
  it.
- **Token in `config.json`.** Phase 2 added `ensureConfigFilePerms` to
  chmod the file to 0600 on every write. The token is sensitive — if you
  ever back up or share `~/.itsybitsy/config.json`, the bot token goes
  with it.

## 6. Rollback options

If something goes sideways and you need to disable Telegram routing
without reverting:

```sh
# In ~/.itsybitsy/config.json, set bot_token to "" or remove the key.
```

The Phase 0 auto-start gate skips dispatcher startup when the token is
unset. No other side effects — `ib watch` boots normally, just without
Telegram.

If you need to fully revert the work:

```sh
git revert <commit-range>
```

The 7 Telegram commits are independently revertable. Phase 1's removal of
the `coordinator.telegram` config key + `plugin:telegram` channel
registration is in `fdc1314` — reverting that one alone restores the
official Telegram plugin path if you want it back temporarily.

## 7. Reporting issues

If a smoke test fails:
- Capture the exact symptom (what you did, what the coordinator saw, what
  Telegram showed, any stderr from `ib watch`).
- Note which step failed and which steps succeeded before it.
- That's enough context to dispatch a fix-worker against the specific
  failure class.
