# itsybitsy

itsybitsy is a multi-agent orchestration system built from three ordinary tools: **git**, **tmux**, and the coding CLIs you already use. It compiles to a single binary, `ib`, which spawns, monitors, and merges fleets of Claude Code (and Codex) agents across all of your repositories. A terminal dashboard, `ib watch`, shows every agent in every repo at once.

The `ib` binary replaces the bash prototype ("ittybitty"). Per-repo state lives in `.itsybitsy/`. [SPEC.md](./SPEC.md) documents the behavior and intentional divergences from that prototype.

## Philosophy

Most agent frameworks wrap a model API and invent a new runtime around it. itsybitsy goes the other way: it composes tools that already work, and it keeps every part inspectable.

- **Interactive CLI sessions.** An agent runs the same `claude` or `codex` you use by hand. Use `ib look <id>` to read its output or `ib send <id> "message"` to send it input. From your terminal, `ib look <id> --follow` attaches read-only to tmux (Ctrl+b d to detach). From a worktree agent, the same command follows watchdog snapshots (Ctrl+C to stop).
- **tmux is the runtime.** Every agent lives in its own detached tmux session. Agents keep working when the dashboard is closed. There is no daemon: if `tmux ls` shows the session, the agent exists.
- **git worktrees are the isolation.** Each agent works on its own branch (`agent/<id>`) in its own worktree. Agents cannot trample your checkout or each other. To review an agent, run `ib diff`; to integrate it, run `ib merge`. It is plain git underneath, and the commit history stays intact.
- **Plain files are the state.** Everything about an agent lives in `.itsybitsy/agents/<id>/` inside the repo: `meta.json`, `prompt.txt`, scripts, logs. No database, no server. The dashboard reads these files directly, and so can you.
- **One writer.** Reads come straight from disk and tmux. Every mutation (spawn, send, merge, retire) goes through an `ib` command — and agents use those same commands to manage *their* sub-agents.

The result is an orchestration system where you can always see what an agent is doing, take the controls yourself at any moment, and clean up with normal git and tmux commands if anything goes wrong.

## What you need

- [Bun](https://bun.sh) — builds (and can run) the project
- [tmux](https://github.com/tmux/tmux) — hosts the agent sessions (`brew install tmux`)
- [Claude Code](https://code.claude.com) — the `claude` CLI that agents run
- Optional: the OpenAI Codex CLI (for `codex:*` models), [Ghostty](https://ghostty.org) (for the "open terminal" keybindings), and a Telegram bot token (to talk to your agents from your phone)

## Install

```sh
git clone <repo-url> && cd itsybitsy
bun install
bun run build            # produces the `ib` binary
sudo cp ib /usr/local/bin/ib
```

Instead of copying the binary, you can add the project directory to your `PATH`. Either way, `ib` must be on `PATH` — the hooks and agent sessions invoke it by name.

## Quick start

```sh
cd ~/code/myproject
ib add                      # register this repo
ib list-repos               # registered repos with their notes (alias: ib repos; --json, --md)
ib hooks install            # install the safety hooks
ib hooks intercept-install  # install the Task interception hook

ib new-agent --type worker "Fix the flaky test in src/foo.test.ts"

ib watch                    # open the dashboard
```

Install both hook sets before you start. They are not installed for you. You can also install them from the dashboard with `h`; see [Hooks](#hooks).

To clone and register a repo in one step, run `ib clone https://github.com/adamwulf/entr-222-pop-references html`. With the default settings, this creates `~/Developer/html/entr-222-pop-references`. Omit `html` to clone directly under `repos.cloneRoot`. HTTPS and SSH URLs are supported, including `git@host:owner/repo.git`.

For private repos, configure a Git credential helper or SSH key before cloning. Git terminal prompts are disabled. Use a plain HTTPS clone URL without embedded credentials, a query string or a fragment. The folder name from the URL must be a valid registry name (1–64 letters, digits, hyphens or underscores). If the folder name collides with another repo's coordinator ID, clone manually into a differently named folder. For a different registry name, run `ib add <path> <name>` on the manual checkout.

The spawn creates a worktree on branch `agent/<id>`, writes the prompt, and starts an interactive Claude Code session in a detached tmux session. From the dashboard (or the CLI) you can then:

```sh
ib agents              # tree of every agent in every repo, with states
ib look <id>           # see the agent's live terminal
ib send <id> "also update the docs"
ib diff <id>           # review its changes
ib merge <id>          # merge its branch and close it
ib merge <id> --keep   # or: merge the same way but leave it running
ib retire <id>         # or: archive it without merging
```

Every command prints usage with `--help`.

## How it works

### Anatomy of an agent

```
<repo>/.itsybitsy/agents/<id>/
├── repo/          # git worktree on branch agent/<id>
├── meta.json      # type, state, model, manager, PIDs, …
├── prompt.txt     # the task
├── start.sh       # launches the CLI inside tmux
└── logs, summaries, outbox
```

The tmux session is named `itsybitsy-<repo-id>-<agent-id>`. A per-agent **watchdog** process monitors the session: it detects the agent's state from the terminal output, nudges agents that stall (capped at 10 reminders per episode), waits out rate limits and resumes the session, and notifies the agent's manager when work completes. Messages to an agent go through a per-agent **outbox** queue, so concurrent senders cannot interleave into one garbled prompt.

### Agent types

Every agent has a type, defined by a markdown file in `~/.itsybitsy/agent-types/<name>.md`. The frontmatter declares the type's model, reasoning effort, permissions, and whether it may spawn sub-agents; the body becomes instructions injected into the agent's session at start:

```markdown
---
name: researcher
description: Specialized research worker
inherits: worker
permissions:
  allow:
    - WebFetch
    - WebSearch
---

## Research Notes

Use the web tools to investigate...
```

Built-in types are installed on first run: `manager` (the default; may spawn sub-agents), `worker` (a leaf; may not), `repo-coordinator` (a per-repo coordinator), and `system-coordinator` (the system coordinator's layer), plus two layer files (`_all.md`, `_non_coordinator.md`) whose permissions and instructions apply to every matching agent. To create a custom type, add a new `.md` file and spawn with `--type <name>`. Types can inherit from each other (`inherits:`) and can be restricted to specific repos (`repos:`). See [docs/agent-types/README.md](./docs/agent-types/README.md).

```sh
ib list-types          # what can I spawn?
ib show-type worker    # full resolved definition
ib init-types          # restore missing built-ins (never overwrites)
```

### Kernel sandbox rollout

Ordinary agents and per-repository coordinators run inside macOS `sandbox-exec`, using the read/write/deny paths and network policy in their agent-type Markdown. This applies to Claude, Codex/fugu, and agy on spawn and resume; unsupported sandbox setup fails closed. There is no Markdown `sandbox.enabled` toggle.

The global `@system` coordinator remains unsandboxed in this staged rollout. Existing running agents do not become sandboxed retroactively: update the live type configuration, install the matching binary and helpers, then refresh/reset repository agents. Start with one worker pilot before migrating the rest. See [the rollout guide](docs/SANDBOX-ROLLOUT.md) for configuration preflight, validation limits, and migration steps.

### Git over SSH from sandboxed agents

A sandboxed agent cannot use `git@github.com:` remotes out of the box. Its proxy forwards only ports 80 and 443, so `github.com:22` is unreachable, and the default `_all.md` denies `~/.ssh`. GitHub also serves SSH on `ssh.github.com:443`, so agents can tunnel through their proxy instead. Your private key stays in `~/.ssh`, which agents still cannot read: macOS's `ssh-agent` holds the key outside the sandbox and signs for the agent's `ssh`. Agents can use the key but cannot read or copy it.

1. Add `ssh.github.com` to `sandbox.domains` in `~/.itsybitsy/agent-types/_all.md`. An entry without a wildcard matches exactly, so a `github.com` entry does not cover it ([all entry forms](docs/agent-types/README.md#sandboxing-defaults-to-enabled-sandbox--paths)).

2. From your own terminal, not an agent, create the files `ssh` needs that are not secret, then point git at the wrapper. Agents can read `~/.itsybitsy/ssh/` but cannot write to it.

   ```sh
   mkdir -p ~/.itsybitsy/ssh
   ssh-keygen -F github.com | grep -v '^#' > ~/.itsybitsy/ssh/known_hosts

   cat > ~/.itsybitsy/ssh/config <<'EOF'
   Host github.com
       HostName ssh.github.com
       Port 443
       User git
       HostKeyAlias github.com
       UserKnownHostsFile ~/.itsybitsy/ssh/known_hosts
       StrictHostKeyChecking yes
       BatchMode yes
   EOF

   cat > ~/.itsybitsy/ssh/git-ssh <<'EOF'
   #!/bin/sh
   # Inside an itsybitsy sandbox, http_proxy points at the agent's proxy: tunnel through it.
   case "$http_proxy" in
     http://localhost:[0-9]*)
       exec /usr/bin/ssh -F "$HOME/.itsybitsy/ssh/config" \
         -o "ProxyCommand=/usr/bin/nc -X connect -x ${http_proxy#http://} %h %p" "$@" ;;
   esac
   exec /usr/bin/ssh "$@"
   EOF
   chmod +x ~/.itsybitsy/ssh/git-ssh

   git config --global core.sshCommand ~/.itsybitsy/ssh/git-ssh
   ```

   `ssh-keygen -F` does not generate a key. It copies GitHub's public host key out of your own `known_hosts`, so the sandboxed `ssh` can verify it is talking to GitHub. The wrapper tunnels only when `http_proxy` points at a localhost port, which is how a sandboxed agent reaches its proxy. Everywhere else it runs plain `ssh`, so your own git works as before.

   On sandbox start and resume, itsybitsy exports the configured wrapper as `GIT_SSH_COMMAND` if Git selects the installed executable above and the session has neither `GIT_SSH_COMMAND` nor `GIT_SSH` set. This lets SwiftPM use the same tunnel for packages and nested submodules, including HTTPS URLs that Git rewrites to SSH. SwiftPM otherwise supplies its own SSH command, which takes precedence over Git's configuration.

3. Load your key into `ssh-agent`: `ssh-add --apple-use-keychain ~/.ssh/id_ed25519` (use your key's file name). `ssh-agent` forgets keys at reboot. To reload yours automatically, add `AddKeysToAgent yes` and `UseKeychain yes` under `Host *` in `~/.ssh/config`.

4. New agents pick up the domain on spawn. For running agents, run `ib sandbox refresh --all` in each repository. To let agents fetch and push without permission prompts, add `Bash(git fetch:*)`, `Bash(git pull:*)` and `Bash(git push:*)` to `permissions.allow`. Check from an agent with `git ls-remote origin`.

While the key is loaded, every agent can push to any repository it can reach. If that is too broad, give agents a separate key with narrower access, such as a per-repository deploy key.

You can copy the wrapper and its SSH configuration to paired machines from the dashboard. See [Publishing agent types and SSH files to peers](#publishing-agent-types-and-ssh-files-to-peers).

### The hierarchy

Agents form a management tree: **you** → the **system coordinator** (`@system`, auto-spawned by `ib watch`, coordinates across repos) → per-repo **coordinators** (optional) → **managers** → **workers**. A manager spawns sub-agents branched from its own branch, reviews their diffs, sends feedback, and merges their work upward — the same `ib` commands you use, gated by hooks so leaf agents cannot spawn. Coordinators are deliberately restricted: they orchestrate through `ib` commands but cannot read or write code themselves.

### Agent states

The dashboard and `ib agents` show one state per agent, detected from `meta.json` plus the live tmux output:

| State | Meaning |
|---|---|
| `creating` | Session is starting up |
| `running` | Actively working |
| `waiting` | Idle — waiting on input or another agent |
| `complete` | Signaled its goal is done |
| `compacting` | Summarizing context |
| `rate_limited` | Hit API rate limits (watchdog auto-resumes) |
| `api_error` / `api_terms` / `api_safeguard` | Terminal API failures |
| `stopped` | Session ended |
| `unknown` | State unclear |

Transient labels (`merging`, `restarting`, `op_stuck`) appear while a lifecycle operation is in flight.

### Talking to agents

`ib send` delivers a message into an agent's session — even a completed or stopped one, which restarts and responds. Targets:

| Target | Delivers to |
|---|---|
| `<agent-id>` | An agent, by id or nickname |
| `@system` | The system coordinator |
| `@coordinator` | Your repo's coordinator (cwd-detected) |
| `@<repo>` | A repo's coordinator |
| `@<repo>/<agent-id>` | An agent in a specific repo |
| `@<team>` | Every member of a team |

You can also supply the message body through stdin or `-f`.

Agents ask you questions with `ib ask`; `ib questions` lists what is pending and `ib acknowledge` clears one. Teams are named groups for broadcast: `ib team create/add/remove/list/delete`, `ib roster <name>`.

### Messaging between paired machines

Run `ib watch` on both machines. For human remote sends, launch the dashboard or run `ib send` from a terminal outside tmux. Local text sends work inside tmux. Use `ib send <machine>/<agent> "message"` for a running agent, or `<machine>/<repo>/<agent>` to choose its registered repo. A bare ID or nickname searches your local repo first. If there’s no match there, it must identify one agent across local repos and connected peers. Use `<machine>/@system` for the peer’s system coordinator and `<machine>/@<repo>` for a registered repo’s coordinator.

In `ib watch`, highlight a paired machine’s agent or its `@system` row to see its live, read-only screen, drawn as a local agent’s is. Press `;` to scroll back through up to 5,000 lines of history and `l` to return toward the latest output; older history is fetched as soon as you scroll into it. An agent whose tmux session is gone shows `No active tmux session`, as a local one does. Press `s` to message the selected agent or coordinator.

A paired machine’s agents sit in the Agents tab beside yours, in italic, in the same row as a local agent: type icon, name, state and age, plus the model and the start of the summary in a wide tree. `⚠` marks one whose manager that machine does not list. Its info panel shows the machine and link status, followed by the same rows as a local agent. After Git Status, the panel shows Full id, Nickname (when set), Type, Model, the sandbox and path lists, and the summary. The lights, Git Status and path lists are read from that machine every 3 seconds, only while the agent is selected, no dialog is open and its info panel shows; the lights stay grey and the paths read `Paths: unknown` until the first answer and after a failed read. Pairing shares each agent’s icon, its sandbox state and up to the first 160 characters of its summary, or of its prompt when it has no summary, so a prompt that short is shared whole, in the agent list. An agent’s path lists cross only for the selected agent’s info panel, cut to what the widest panel shows. A longer prompt is read in full only while the INITIAL PROMPT pane shows it.

The right pane shows a paired machine’s agent as it shows yours: AGENT LOG, WATCHDOG LOG, PROXY LOG, INITIAL PROMPT and STATUS beside its screen, and DIFF, DENIALS, ERRORS and QUESTIONS at full width. While one of these modes shows a paired machine’s agent, that machine sends what its own dashboard shows there: for DIFF, the agent’s committed diff; for STATUS, its `ib status` output, which includes the agent’s worktree path on that machine; for the three log modes, tail windows of its `agent.log`, `watchdog.log` and `sandbox-proxy.log`; and for DENIALS, its denial lines. Nothing is read for a mode that isn’t showing or while a dialog is open. ERRORS is this dashboard’s own list, so `c` and Enter act on it as on a local row.

A paired machine’s agent with a pending `ib ask` question shows its name in red. Select it and press `q` to see its questions; Enter answers one and Esc acknowledges it on that machine.

Ordinary messages from a human shell or the dashboard carry the same user label as local sends. An agent can only send as itself and appears as `[sent by agent <machine>/<repo>/<id>]`. A successful send confirms that the receiver queued the message. Delivery to the recipient follows.

Repeat `--attach <file>` to send several files to a local or remote recipient.

```sh
ib send laptop/photos/reader --attach ./plot.png --attach ./data.csv "Compare ./plot.png with ./data.csv"
```

In the dashboard, press `s` on a remote agent or coordinator row, drop a file from outside the project into the message and press Send. The receiver copies attached files under `/tmp/itsybitsy-attachments-*`, rewrites matching paths in the text and appends an `Attachments copied to this machine:` block mapping originals to copies. Delivered directories are read-only to agents. `ib` never deletes delivered files. They stay available until the OS cleans up `/tmp`.

Press `h` → **Config** to edit the integer limits under `peering.attachments`. Defaults are `maxFileMB` 1024 (0–65536), `maxMessageMB` 2048 (0–131072), and `maxFiles` 20 (0–100). MB means MiB. When both sizes are positive, the message limit must cover at least one maximum-size file. Zero in any field rejects every attachment, even an empty file. The receiver enforces its own limits and each refusal names the machine, limit and value.

The `s` dialog of a local or remote agent has a **To:** field: this agent (the default), all agents, local agents or remote agents. From the message editor, press Shift+Tab to reach **To:** and Enter or Space to open the list. Ctrl-A cycles the recipient from any control. Local agents are every agent with a live tmux session on this machine, remote agents every agent of a connected paired machine that is not stopped, whatever the tree's filter or Favorites show. Files the message names are offered once, in one picker, and each remote agent gets its own copy. A send with remote recipients shows one `sending to N agents… k/N` entry in the header, and Esc there cancels whatever is not written yet. The notice counts the agents that got it. Send the same draft again to retry only the agents that failed or were cancelled; an agent whose outcome is unknown is never sent it twice, so check it first.

Press Ctrl-C during a CLI send, or Esc on the dashboard’s transfer row. `cancelled before sending` means nothing was queued. With `outcome unknown`, the full message may already be queued. Check the recipient before sending again.

### Publishing agent types and SSH files to peers

Start `ib watch` from a human terminal outside tmux. Press `I` to open **Peers**, then Down and Enter from **Pair with id** to review **Publish agent types and SSH files**. Press `y` to publish to all paired peers. Both machines must support the combined publish.

Each receiving peer replaces the top-level Markdown files in `~/.itsybitsy/agent-types/` and mirrors the entire `~/.itsybitsy/ssh/` directory, including executable permissions. Files absent from the publisher's copy are removed. **If the publisher has no `~/.itsybitsy/ssh/`, the receiver deletes its own SSH directory.** An empty SSH directory produces an empty SSH directory on the peer. Before replacing or deleting anything, the receiver saves its previous agent types and any existing SSH directory in a ZIP under `~/.itsybitsy/agent-types-backups/`. Only the publisher is prompted.

Keep private keys in `~/.ssh` outside the published directory. On each machine, set Git's `core.sshCommand` to its local wrapper path and load its identity into `ssh-agent`. If publishing removed the wrapper named by a peer's global `core.sshCommand`, update that setting on the peer before using Git over SSH. See [Git over SSH from sandboxed agents](#git-over-ssh-from-sandboxed-agents).

After confirmation, Esc closes setup while the publish continues. Reopen **Peers** to see the progress or per-peer results. Publish again to reach peers that were offline. If a result is unconfirmed, check that peer before retrying.

### Sync historical usage over the peer link

Pair the installs in `ib watch` and keep it open on each machine. Run `ib usage scan --peers` from one install, then `ib usage web` to see every machine's usage together. The command scans local history and requests a scan from every peer connected at startup. Each scan publishes its result for paired peers, and the command fetches each peer's new snapshot as soon as that peer's scan commits. It reports any failed or unconfirmed scan or fetch. A peer that was already offline can run `ib usage scan` locally when it is back.

Run `ib usage sync` to fetch the latest snapshot each peer has published without asking it to scan again. Sync also republishes this install's last committed scan. Sync reports the last scan and fetch times for each peer. A failed pull keeps that peer’s last good snapshot.

### Managing agents on paired machines

In `ib watch`, press `.` to favorite a remote agent or pin a remote-only repo header. Both preferences are saved on this machine.

Press `@` to jump to a remote agent as you would to a local one. The list names it `<machine>/<repo>/<agent>`, so you can type any of those parts, its nickname or its summary, even when long names cut them from the list's line. It lists the agents the tree shows, so the `V` filter and the Favorites tab narrow it. Repos only a peer has and the peers' coordinators are not listed; select them with `j`/`k`.

Start the dashboard from a human terminal outside tmux. Select a remote agent and press `m` for its merge check and confirmation, `x` to confirm retirement, `P` to confirm pausing it, or `R` to resume a stopped agent. The merge dialog includes the usual **Keep agent after merge** checkbox. In a remote agent's `s` dialog, **Send Esc** sends Escape to its tmux session on that machine, as it does for a local agent.

Press `N` to give a remote agent a nickname (empty clears it), `!` to force-kill it and its agents after the usual confirmation, or `r` to pick its new manager. The `r` picker lists the managers that machine's own picker offers, and that machine checks the choice again before it writes it, so a manager that became one of the agent's descendants or a worker in the meantime is refused. A per-repo coordinator on a paired machine stays read-only. These three are dashboard-only: the CLI has no remote form of them, and `ib nuke` stays local.

From a human terminal outside tmux, `ib merge`, `ib retire`, `ib resume` and `ib rehire` accept `<machine>/<agent>` or `<machine>/<repo>/<agent>`. After retirement the row disappears. Run `ib rehire <machine>/<agent>` to restore it from the receiving machine’s archive. Both machines need a connected `ib watch`. A merge waits up to two minutes and the other commands wait up to 30 seconds. If the outcome is unknown, check the receiving machine before trying again.

To inspect a remote agent’s changes in your configured `externalDiffTool`, select its row in `ib watch` and press `o`, or `O` to diff it against its manager’s branch as you would a local agent. Register the repo under the same name on both machines and fetch or pull if your copy lacks the remote merge base. The tool opens in a temporary local checkout and shows committed and uncommitted tracked changes, including binary changes. For `O` that checkout also has the manager’s branch, `agent/<manager>`, as it stands on the remote machine, even when its newest commits exist only there. Each patch is limited to 64 MiB, and the remote machine stops preparing a diff after 50 seconds. While its reads are busy it answers `busy, try again`.

Press `S` on a remote agent to save a debug snapshot of its pane, as for a local agent. Its machine takes a fresh capture and saves the snapshot in that agent's `debug-logs` and its own `~/.itsybitsy/snapshots`, and your dashboard saves a copy in your `~/.itsybitsy/snapshots` as `<peer id>-<repo>-<agent>-snapshot-<time>-<state>-unwrapped.txt` and `-wrapped.txt`. The note you type then goes next to both machines' copies. A note longer than about 4 KB is refused. Snapshots are written only into real folders: when an agent's directory, its `debug-logs` or a `~/.itsybitsy/snapshots` folder is a symlink, on either machine, `S` (local `S` too) is refused with `Snapshot directory is not a plain directory` and nothing is written through the link.

### Remote terminals on paired machines

Press `C` on a remote agent in `ib watch` to open its tmux session in a new Ghostty window, attached over the peer link with full input. Start the dashboard from a human terminal outside tmux, as for remote sends. The dashboard starts a local tmux session, `ib-remote-<peer id>-<repo>-<agent>-<hash>`, running `ib peer attach <machine>/[<repo>/]<agent>`; you can also run that command in any terminal while `ib watch` owns this machine’s peer endpoint. The remote window takes your window’s size while attached and goes back to its fixed width when you leave. Leave with the remote tmux’s detach key: inside the local tmux window, press the prefix twice so it reaches the remote one. Closing the Ghostty window leaves the local session, and the remote attach, running, so the remote agent’s window keeps your size; `C` reopens it, and detaching ends it. While the window is open, the dashboard’s pane for that agent shows `[opened in terminal]`, as it does for a local agent.

A paired machine gets a full tmux client on your agents’ sessions, and tmux commands can open a shell outside the agent sandbox. Pair only installs you control. The reverse also holds: a local agent that can reach your tmux server (a spawning type, or an unsandboxed agent allowed to run `tmux`) can type into an open remote terminal or start one, and so reach the peer’s shell. `ib peer remove` ends that peer’s live terminals within 5 s.

### Models

Models are selected as `<cli>:<model>` — for example `claude:opus` or `codex:gpt-5-codex` — so one flag picks both the CLI and the model. `ib list-models` shows the known selectors. Reasoning effort is threaded the same way: `--effort low|medium|high|xhigh|max` (Codex has no `xhigh`/`max`; both map to its `high`). Defaults live in config and in the agent-type files.

Set `model: codex:<model>` or `model: lmstudio:<model-id>` in `~/.itsybitsy/agent-types/system-coordinator.md` or `repo-coordinator.md` to choose either backend for that coordinator. Both require stable Codex CLI 0.165.0 or newer. The next launch reads the setting. LM Studio uses Codex with the local LM Studio server. Repo coordinators run in the main checkout with coordinator permissions.

### Telegram (optional)

Set a bot token (`ib config set channels.telegram.bot_token <token>`) and allow your chat (`ib tgallow <chat_id>`), and itsybitsy becomes a two-way bridge: messages from your phone are delivered to the system coordinator, and the system coordinator can reply with `ib tgsend`, react with `ib tgreact`, and send files with `ib tgsendfile`. Other agents cannot use these three commands. Attachments, reactions, and a few slash commands (`/restart`, `/context`, `/compact`) work in both directions.

The bridge runs in `ib watch` for all three coordinator backends. Telegram queues `/clear` and `/compact` for the current coordinator conversation and drops them if that conversation changes before delivery. With Codex and LM Studio, `/context` reads the live context gauge when available, and `/compact` takes no arguments. Use `/restart` or `/respawn` to start a fresh process with the current coordinator configuration.

## The dashboard

`ib watch` is a full-screen TUI: a sidebar tree of every repo and agent (with Agents / Teams / Favorites tabs on `1`/`2`/`3`), a live view of the selected agent's terminal, an info panel, a chat pane for the system coordinator, and a right pane that cycles between diff, git status, errors, and pending questions.

The tree nests each agent beneath its manager, oldest first, by the same rule for your agents and a paired machine's, and leaves none out. A loop of managers is drawn from its first member, an agent that names itself as its manager is a top-level row, and the agents of a per-repo coordinator sit at the top of their repo; the coordinator itself is reached from the repo header. `ib list`, `ib state` and `ib agents` list these agents too. The Favorites tab shows each favorite and every agent whose chain of managers leads to one. The `V` filter's running-only view hides stopped agents, but keeps a stopped manager while one of its agents is live, on either machine.

### Keybindings

Press `?` in the dashboard for this list.

| Group | Key | Action |
|---|---|---|
| Navigate | `j` / `k` / `↑↓` | Select agent |
| | `1` / `2` / `3` | Switch sidebar (Agents / Teams / Favorites) |
| | `@` | Fuzzy jump to agent/repo/coordinator |
| | `/` | Command palette: fuzzy search every dashboard command and its key, and run it; also the pane modes that have no key |
| Panes | `p` / `n` / `←→` | Cycle panes for an agent, the local system coordinator or a repo header with a coordinator. System DENIALS are read-only because `@system` has no sandbox. |
| | `d` / `g` / `e` / `q` | Diff / status / errors / questions |
| | `j` / `k` / `Space` / `Enter` | In the DENIALS pane (`p` / `n` to it, then `Tab` until its title is highlighted): move (`J` / `K`: to the last / first row) / select a denial (again to widen a command, or go up a folder) / approve the selection and refresh the agent's sandbox, after a confirmation |
| | `[` / `]` | Resize split |
| | `;` / `l` | Scroll up / down |
| Actions | `s` / `E` | Send message (its **To:** field, Ctrl-A, picks this agent, all, local or remote agents) / cross-repo send |
| | `a` | New agent |
| | `m` | Merge (runs merge-check first) |
| | `x` / `!` | Retire / nuke |
| | `R` / `P` | Resume / pause. On a repo header, `R` starts a fresh coordinator and discards session grants. Use DENIALS or `ib sandbox refresh @<repo>/<coordinator-id>` to refresh a saved repo coordinator session. |
| | `r` / `N` | Reassign manager / nickname |
| | `b` | Add permission; `Tab` toggles sub-agent spawning |
| | `T` / `t` | Create team / add agent to a team or remove it from one |
| | `.` | Favorite / unfavorite agent (★, Favorites tab) |
| Teams tab | `t` | Edit roster (on a team) |
| | `x` | Disband team / remove a member (on a team) |
| | `x` | Remove from team / retire (on a member; asks which) |
| Repos | `+` / `A` | Add repo |
| | `x` / `D` | Remove repo (on a repo header) |
| | `r` | Rename repo (on a repo header) |
| | `c` | Clone here (on a repo header only a peer has): clone it under `repos.cloneRoot` and register it |
| | `f` | Fix resolvable health warnings |
| | `V` | Cycle filter: all / non-empty / running-only |
| | `.` | Pin repo (on a repo header; stays visible under `V`) |
| Open | `w` / `o` / `O` | Worktree in Finder / external diff / diff vs manager |
| | `G` / `C` | Ghostty: repo worktree / agent's tmux session (on a remote agent, `C` attaches over the peer link) |
| | `S` | Save debug snapshot (on a remote agent, its machine saves it and you keep a copy) |
| App | `h` | Open setup (Hooks, Config, Peers, Scheduled) |
| | `I` | Open Peers to see this install's id, check links, pair, or publish agent types and SSH files |
| | `?` / `Ctrl-C` | Help / quit |

## CLI overview

| Group | Commands |
|---|---|
| Repos | `add`, `clone <git-url> [subfolder]`, `remove`, `list`, `list-repos` (`repos`), `push`, `pull`, `notes show/set/clear` |
| Spawning | `new-agent` (`new`), `list-types`, `show-type`, `init-types`, `list-models` |
| Monitoring | `watch`, `agents` (`tree`), `look`, `status`, `diff`, `info`, `state`, `check`, `questions` |
| Usage | `usage scan [--peers]`, `usage sync`, `usage web` |
| Messaging | `send`, `ask`, `acknowledge`, `log` |
| Lifecycle | `merge-check`, `merge`, `retire`, `rehire`, `resume`, `respawn` (`restart`), `nuke`, `nickname` |
| Teams | `team create/add/remove/list/delete`, `roster` |
| Setup | `config`, `hooks install/uninstall/status`, `hooks intercept-*` |
| Telegram | `tgallow`, `tgdeny`, `tgsend`, `tgreact`, `tgsendfile` |

`ib nickname <id> <name>` sets the nickname of an agent on this machine, with the same checks `N` runs in `ib watch`; `--clear` or `""` removes it, as an empty `N` entry does, and with no name it prints the current one.

`ib state --cleanup` finds and kills orphaned tmux sessions and processes; add `--dry-run` to preview.

`ib check [--repo <name|path>] [--json]` reports local install health without making changes.

`ib usage scan` imports local agent metadata and Claude Code, Codex, and Antigravity CLI sessions into the private SQLite index at `~/.itsybitsy/usage/index.sqlite`. It reads native logs and retained agent transcripts, and reconciles copies of the same session. For conflicting copies it uses recorded source corrections and favors complete local native observations when precedence is uncertain. Imported history remains available after source logs expire. Run it independently of `ib watch`.

```sh
ib usage scan --repo itsybitsy --since 2026-11-01 --json
ib usage scan --session-root codex=/Volumes/Backup/codex/sessions --rescan
```

The default report includes indexed history for previously registered repos. Repeat `--repo` to scope the report and agent metadata scan to several currently registered repos. Shared transcript roots can still contribute to file counts and warnings. Repeat `--session-root` with a Claude projects directory, a Codex sessions or archived sessions directory, or an agy brain directory. These roots supplement the standard locations. Claude discovery uses `CLAUDE_CONFIG_DIR` when set. `--rescan` forces a refresh of the selected sources. Daily and monthly boundaries default to `America/Chicago` and accept an override with `--timezone`.

With `--peers`, all other scan flags apply locally. Each peer uses its own registry, session roots, and defaults. The command exits with status 1 if a scan fails or its result is lost. In JSON mode, `--peers` adds a `peers` array with each peer's `id`, `name`, `ok` and an `error` on failure. A failed local scan supplies `localError` in place of the local report. An unpaired install reports an empty peer list. If pairing exists but the connected-peer list is unavailable from `ib watch`, the command reports `peerError` and still runs the local scan.

JSON report schema 2 includes the recorded agent type and the operational role of attributed usage. Review and mixed review assignments appear in `agents.reviewWorkloads`. `sessionCoverage` groups sessions by harness and the month of their first reconciled usage observation. For sessions without usage observations, it uses the first known record month or an unknown month. It shows how many sessions had measured usage or records with missing counters. File warnings describe the individual copies read by the scan.

Agent coverage describes the agents created in the reporting window. Session matches, metering availability, and attribution use all indexed dates. When repository metadata coverage is incomplete, a working directory can establish the repo while the owner remains unresolved. Token totals use recorded event times, so they can include work by agents created earlier. Usage with an unknown date or interval appears in a separate unbucketed total even when `--since` is set. The summary shows cache reads and writes alongside input and output. Claude input includes both cache reads and cache writes. Codex input includes cached input, and output includes reasoning. Codex rollouts can be plain `.jsonl` or Zstandard-compressed `.jsonl.zst`. LM Studio desktop files appear in the inventory, with token usage from LM Studio and Fugu Codex sessions included through their rollouts.

The JSON report's `claudeCostEstimates` section includes the latest recorded estimate per session, with per-model costs and cache-write durations when available. Each estimate covers the session's lifetime, including spend Claude restored from earlier history. `--repo` scopes the estimates and `--since` applies to token totals. Use provider invoices for billed spend.

Run `ib usage web` and open the full URL it prints in your browser. The read-only dashboard uses the latest committed local scan and cached snapshots from paired peers, including peers that are offline. It works with `ib watch` closed. Its Tokens/Dollars toggle (or the U key) switches every total, chart and table between token counts and list-price US dollars, so models with very different token counts compare on cost; `ib usage web --unit usd` opens it in dollars. Prices come from the table in `src/usage/pricing.ts`, and the page names any model without a price.

`ib pull <repo>` fast-forwards the repo's merge base branch (`main` unless you set another in the Info panel) from the remote it tracks (every remote when it tracks none), or rebases it with `--rebase-merges` when it has diverged. It never forces, never rebases away commits another remote's copy of the branch already had when last fetched, and does nothing with uncommitted changes. A conflicted rebase is aborted; add `--interactive` to leave it in progress, with the conflicted files and next steps printed.

## Hooks

### Worktree setup before the agent CLI starts

Create either or both of these Bash files. Itsybitsy runs them in order on each start
or resume of an agent with its own worktree, including a rehire.

1. `~/.itsybitsy/hooks/worktree.sh` for setup shared across repositories.
2. `<main-checkout>/.itsybitsy/hooks/worktree.sh` for repository-specific setup.

The file can stay gitignored. Each script runs in a separate Bash process with the
agent's worktree root as its working directory. For example, `mkdir -p .cache/build`
creates a build directory in each worktree. A regular file needs no executable bit.
With the kernel sandbox enabled, hooks use the agent's read and network policy.
They can write within the worktree and their temporary directory (`$TMPDIR`),
subject to the agent's normal path restrictions. A symlink's target must already
be readable under that policy. With the kernel sandbox disabled, Bash runs with
the launching user's permissions.

The launch waits for both hooks. If either exits nonzero, the command reports the
failing path and status, leaves the agent stopped, and preserves output in its `agent.log`.
If a hook failed on the very first launch, fix the hook and start a new agent.
For a brokered command that times out during setup, check `ib list` and the
agent log for the eventual result before starting another agent.

### Claude Code hooks

Claude Code hooks are how itsybitsy steers Claude. There are two groups: the hooks for **your own** Claude session, which you install once, and the hooks for **agent** sessions, which itsybitsy writes for you.

### Your own Claude session: install both

Enable both hook sets. Neither is installed automatically. Both are written to `~/.claude/settings.json`, so they apply to every Claude Code session you start, in every repo.

| Hook set | What it does | Install with |
|---|---|---|
| **Safety hooks** | Stops your Claude from `cd`-ing into agent worktrees. Adds a summary of agent status to its context on each prompt, and after a `Bash` or `Task` call when the status has changed. At session start, tells it how to use `ib`. | `ib hooks install` |
| **Task interception** | Makes Claude's built-in sub-agent tools (`Task`, `Agent`, `TaskCreate`) spawn real `ib` manager agents, so delegated work runs in its own tmux session and worktree where you can see it. Also denies `AskUserQuestion` (Claude is told to use `ib ask`) and `sleep` polling loops. | `ib hooks intercept-install` |

**From the dashboard:**

1. Register at least one repo (`ib add`, or `+` in the dashboard). Until a repo is registered, the dialog cannot install hooks.
2. Run `ib watch` and press `h`. The setup dialog opens on its **Hooks** tab, which lists **Safety hooks** and **Task interception**: `[x]` installed, `[~]` partly installed, `[ ]` not installed.
3. Select each row with `j`/`k` and press `Enter` to install it. Do this for both rows until both show `[x]`. (`Enter` on a row that is already installed uninstalls it.)
4. Press `Esc` to close.

**From the command line:**

```sh
ib hooks install            # safety hooks
ib hooks intercept-install  # Task interception
```

Both commands are safe to run again: they only add what is missing.

**Check that both are installed:**

```sh
ib hooks status             # prints: installed | partial | not-installed
ib hooks intercept-status   # prints: installed | not-installed
```

`partial` means that some of the safety hooks are missing from `~/.claude/settings.json`, for example after a hand edit. Run `ib hooks install` again (or press `Enter` on the row) to add them back.

After installing, start a new Claude session (or restart the ones that are open) so that it loads the hooks. The hooks call `ib` by name, so `ib` must stay on your `PATH`.

To remove them, run `ib hooks uninstall` and `ib hooks intercept-uninstall`, or press `Enter` on an installed row in the `h` dialog. Only itsybitsy's entries are removed. Your other settings stay as they are.

### Agent sessions: nothing to install

Each agent's hooks are written into its `settings.local.json` when it is spawned. They enforce path isolation, report state changes, inject the agent-type instructions at session start, and gate sub-agent spawning.

## Slash commands

itsybitsy auto-installs two Claude Code slash commands (to `~/.claude/commands/`, never overwriting existing files). Use them after editing agent-type files so a running agent picks up the changes:

| Command | Action |
|---|---|
| `/respawn` | Restart this agent's Claude session in the same worktree; the SessionStart hook re-reads `~/.itsybitsy/agent-types/`. |
| `/restart` | Alias for `/respawn`. |

Both shell out to `ib respawn`, which also works directly from the CLI: `ib respawn <id>`, or `ib respawn @system` for the system coordinator.

## Configuration

User-wide config lives in `~/.itsybitsy/config.json`, managed with `ib config list|get|set|add|remove|unset`:

| Key | Default | Meaning |
|---|---|---|
| `model` | `claude:opus` | Default model selector for new agents |
| `effort` | `xhigh` | Default reasoning effort |
| `peering.attachments.maxFileMB` | `1024` | MB per file, 0–65536 |
| `peering.attachments.maxMessageMB` | `2048` | MB per message, 0–131072, at least maxFileMB when both are positive |
| `peering.attachments.maxFiles` | `20` | Files per message, 0–100 |
| `maxAgents` | `10` | Max concurrent agents per repo |
| `allowAgentQuestions` | `true` | Let agents ask the user questions |
| `externalDiffTool` | — | Enables `o`/`O` (e.g. `"code --diff"`) |
| `createPullRequests` | `false` | Tell top-level agents to open a PR when done (needs `gh` + a remote) |
| `merge.pushAfterMerge` | `false` | Push a merged merge base branch (`main` unless you set another) to the remote it tracks (every remote when it tracks none). In `ib watch`, the agent closes or resumes before the background push finishes. A failed push raises a red notice. |
| `notifications.sayOnQuestion` | `true` | Speak when an agent asks a question |
| `tree.groupByParent` | `false` | Group repos under their parent directory |
| `repos.cloneRoot` | `~/Developer` | Root directory for `ib clone` and the dashboard's `c` (Clone here), which mirrors the peer's folders under it |
| `hooks.injectStatus` / `hooks.statusVisible` | `true` | Agents-status injection in the main session |
| `channels.telegram.bot_token` | — | Telegram bridge |

The attachment limits apply to explicit CLI attachments and to files sent from remote dashboard rows. Each machine checks its own limits. Text-only messages still work when attachments are disabled. See [Messaging between paired machines](#messaging-between-paired-machines).

Per-agent-type permissions do **not** live here — they live in the agent-type `.md` files (old `permissions.*` config keys are deprecated and print migration hints).

## Going deeper

- [SPEC.md](./SPEC.md) — the authoritative behavioral spec: lifecycle, hooks, state detection, coordinators, teams
- [SPEC-CODEX-MODEL.md](./SPEC-CODEX-MODEL.md) — design source-of-truth for Codex CLI support
- [docs/implementation-notes.md](./docs/implementation-notes.md) — field guide to the code: what lives where
- [docs/agent-types/README.md](./docs/agent-types/README.md) — authoring and customizing agent types

## Development

```sh
bun run test           # all tests must pass (bun test --parallel)
bunx tsc --noEmit      # zero TypeScript errors
bunx tsc --noEmit -p src/usage/web/tsconfig.json  # browser client typecheck
bun run build          # rebuild the `ib` binary
```

After rebuilding, confirm the binary dispatches: `ib list-types` should print a table.

`./bounce.sh` runs `./ib pull ./`, `./build.sh` and then `./ib watch` in a loop: each time `ib watch` quits, it counts down 5 seconds, pulls, rebuilds, and relaunches. A failed pull (uncommitted changes, `main` not checked out, no fast-forward) prints a message and builds what is checked out; a fresh clone skips the pull until the first build makes `./ib`. Press Ctrl-C during the countdown to stop the loop. It rebuilds only this checkout's `./ib`, so merged ib work reaches hooks and agents only when the `ib` on your `PATH` is that file: add the project directory to `PATH` (or symlink `ib` to it) rather than copying the binary to `/usr/local/bin`. After each run it appends how `ib watch` ended (its exit status, with any signal decoded) to `~/.itsybitsy/watch.log`, next to `ib watch`'s own `[crash]` and `[exit]` entries. It also keeps a copy of `ib watch`'s stderr, where a Bun panic is printed, in `~/.itsybitsy/watch-stderr.log`. SPEC.md §8.14 explains how to read these records.

The system coordinator can start a bounce itself with `ib bounce`, which quits `ib watch` 5 seconds later (so Claude Code can save the coordinator's last turn first); the relaunched `ib watch` resumes the coordinator's session, tells it when the bounce happened and whether `ib` was rebuilt, and then sends it "ib watch has restarted after a bounce". `ib bounce` refuses unless exactly one `ib watch` is running and `bounce.sh` started it. A bounce leaves per-repo coordinators running.
