#!/usr/bin/env bun
import { collectSendCleanupDiagnostics, finishSendCleanup } from "./send-cleanup";
import { sameRepoPath } from "./repo-identity";
import * as runtimeNames from "./runtime-names";
/**
 * ib — Cross-repo agent management dashboard
 * CLI entrypoint
 */

import { isAbsolute, join, resolve } from "path";
import { userHome } from "./home";
import { addRepo, removeRepo, listRepos, repoDisplayName, resolveRepo, repoResolutionError, setRepoNotes, type RepoEntry } from "./registry";
import { REPO_COORDINATOR_TYPE } from "./coordinator-type-names";
import type { PeerEnqueueOptions, ResolvedCallerContext } from "./ib-commands";
import type { Agent, AgentMeta } from "./agents";
import { resolvePathsConfig } from "./sandbox";
import { isValidAgentId, isValidPeerSenderIdSegment, isValidShellPath, tmuxSessionTarget } from "./validation";
import { resolveAgentFromCwd, SYSTEM_AGENT_ID } from "./hooks/shared";
import { collectAgents, listAgents, type ListOptions } from "./list-command";
import type { PeerAgentGroup } from "./peer-listing";
import { findOwnRepo, matchAgentById, resolveAgentTarget, resolveTarget } from "./resolve-target";
import { getIbBuildIdentity } from "./ib-version";

export { collectAgents };
export { formatAgentPathPolicy } from "./read-command-format";

// `ib send` target resolution lives in resolve-target.ts (the watchdog's send
// broker uses it too); re-exported here for existing callers.
export { matchAgentById, resolveTarget };

const args = process.argv.slice(2);
const command = args[0];

/** Resolve debug-log routing for hooks that may run from a shared repo cwd. */
export async function resolveHookLogAgentDir(cwd: string, agentId?: string): Promise<string | null> {
  const { resolveAgentDir } = await import("./hooks/slow-hook-logger");
  if (agentId !== undefined) {
    if (agentId === SYSTEM_AGENT_ID) {
      const system = resolveAgentFromCwd(cwd);
      return system?.agentId === SYSTEM_AGENT_ID ? system.agentDir : null;
    }
    if (!isValidAgentId(agentId)) return null;
    try {
      const { resolveBoundHookAgent } = await import("./hooks/agent-context");
      return (await resolveBoundHookAgent(agentId, cwd)).agentDir;
    } catch {
      return null;
    }
  }
  return resolveAgentDir(cwd, agentId);
}

/** Resolve an exact agent ID inside one already-selected repository only. */
export async function findAgentByIdInRepo(id: string, repo: RepoEntry): Promise<Agent | null> {
  const { readAllAgents } = await import("./agents");
  const { agents } = await readAllAgents(
    [{ path: repo.path, name: repoDisplayName(repo) }],
    false,
  );
  return agents.find((agent) => agent.id === id) ?? null;
}

/**
 * Resolve an internal launcher PID update to the one registered agent whose
 * canonical launch directory is exactly `cwd`.
 *
 * Agent IDs are only unique within a repository. Looking up an ID across the
 * registry and taking the first match can therefore write another repository's
 * metadata. Launch scripts run with cwd set to the agent's canonical work path:
 * the registered repo root for worktree:false agents, or the agent worktree
 * root otherwise. Binding both pieces makes duplicate IDs unambiguous without
 * accepting a caller-supplied repository path.
 */
export async function resolveLauncherAgentDir(
  agentId: string,
  cwd: string,
  repos: RepoEntry[],
): Promise<string | null> {
  if (!isValidPeerSenderIdSegment(agentId)) return null;

  const { realpath } = await import("fs/promises");
  let canonicalCwd: string;
  try {
    canonicalCwd = await realpath(cwd);
  } catch {
    return null;
  }

  const matches = new Set<string>();
  for (const repo of repos) {
    if (!isAbsolute(repo.path)) continue;

    let repoPath: string;
    try {
      repoPath = await realpath(repo.path);
    } catch {
      continue;
    }

    const agentDir = runtimeNames.agentDir(repoPath, agentId);
    const metaFile = Bun.file(join(agentDir, "meta.json"));
    try {
      if (!(await metaFile.exists())) continue;
      const meta: unknown = await metaFile.json();
      if (!meta || typeof meta !== "object" || Array.isArray(meta) ||
          (meta as { id?: unknown }).id !== agentId) {
        continue;
      }

      if (!isValidAgentId(agentId) && ((meta as AgentMeta).agentType !== REPO_COORDINATOR_TYPE || (meta as AgentMeta).worktree !== false)) continue;

      const expectedCwd = (meta as { worktree?: unknown }).worktree === false
        ? repoPath
        : await realpath(join(agentDir, "repo"));
      if (expectedCwd !== canonicalCwd) continue;

      // A registered agent directory is a concrete protected target, not a
      // symlink that may redirect the metadata mutation outside the repo.
      const canonicalAgentDir = await realpath(agentDir);
      if (canonicalAgentDir !== agentDir) continue;
      matches.add(canonicalAgentDir);
    } catch {
      // Missing, malformed, or concurrently removed records supply no launch
      // authority. Continue so one other exact cwd-bound record can still win.
    }
  }

  return matches.size === 1 ? matches.values().next().value ?? null : null;
}

/** Print an IbCommandResult and exit. */
export async function printAndExit(result: { ok: boolean; exitCode: number; stdout: string; stderr: string }): Promise<never> {
  if (result.stdout) console.log(result.stdout);
  if (result.stderr) console.error(result.stderr);
  await finishSendCleanup();
  process.exit(result.exitCode);
}

/**
 * Read message/prompt body from stdin when it is piped (not a TTY), trimming
 * surrounding whitespace to match `send`'s historical semantics. Returns an
 * empty string when stdin is a TTY, so an interactive invocation with no
 * positional arg never blocks waiting for input.
 *
 * This is the shared stdin-reading core behind the heredoc fallback for
 * `ib send`, `ib new-agent`, and `ib ask`. It mirrors the established pattern
 * (`for await (const chunk of process.stdin)`) used by `send` and `parse-state`
 * — deliberately NOT `Bun.stdin.stream()` — so all three CLI paths stay
 * consistent.
 */
export async function readStdinIfPiped(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: string[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
  }
  return chunks.join("").trim();
}

/**
 * `ib send`'s message body, read at most once, by precedence: inline > file >
 * stdin. The send broker reads it before the direct path does, and the direct
 * path still runs when the watchdog cannot take the request; a second stdin
 * read would return "", so that fallback would print the usage and fail.
 */
export function messageBodyReader(
  inlineMessage: string,
  fileContent: string | undefined,
  readStdin: () => Promise<string> = readStdinIfPiped,
): () => Promise<string> {
  let body: Promise<string> | undefined;
  const read = async (): Promise<string> => {
    if (inlineMessage) return inlineMessage;
    if (fileContent !== undefined) return fileContent;
    return readStdin();
  };
  return () => (body ??= read());
}

/**
 * Injectable check for whether the system-coordinator tmux session is running.
 * Default implementation probes the coordinator's tmux server. Tests can
 * override via `setSystemCoordinatorHasSessionFn()` to avoid invoking tmux.
 */
async function probeSystemCoordinator(sessionName: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const { systemCoordinatorSessionProbeArgs } = await import("./coordinator");
  signal?.throwIfAborted();
  const process = Bun.spawn(systemCoordinatorSessionProbeArgs(sessionName), {
    stdout: "ignore", stderr: "ignore", signal, killSignal: "SIGKILL",
  });
  return await process.exited === 0;
}

let systemCoordinatorHasSessionFn = probeSystemCoordinator;

export function setSystemCoordinatorHasSessionFn(fn: typeof probeSystemCoordinator): void {
  systemCoordinatorHasSessionFn = fn;
}

export function resetSystemCoordinatorHasSessionFn(): void {
  systemCoordinatorHasSessionFn = probeSystemCoordinator;
}

/**
 * Build the synthetic Agent used to deliver @system messages through the
 * standard sendMessage path. The recipient log/state writes inside sendMessage
 * target an agent dir that does not exist (the system coordinator has no agent
 * dir by design) — logAgent and writeAgentState both swallow missing-dir
 * errors. We pick the sender's repo as the synthetic repoPath when detectable
 * so sendMessage's sender-log write lands in the correct repo.
 */
export function buildSystemCoordinatorAgent(
  tmuxSessionName: string,
  cwd: string = process.cwd(),
): Agent {
  const m = runtimeNames.matchWorktreeRepo(cwd);
  const repoPath = m ? m[1]! : "/tmp";
  return {
    id: "ib-coordinator",
    repoPath,
    repoName: "system",
    repoRegistryName: "system",
    meta: {
      id: "ib-coordinator",
      session_id: "",
      tmux_session: tmuxSessionName,
      prompt: "",
      manager: null,
      created: "",
      created_epoch: 0,
      worktree: false,
      worker: false,
      model: "",
      claude_pid: "",
    },
    state: "running",
    age: "",
    archived: false,
    children: [],
  };
}

/**
 * Deliver a message to the system coordinator's tmux session via the standard
 * sendMessage path. Returns an IbCommandResult — the caller is responsible for
 * printing output and exiting with the appropriate code.
 *
 * If the coordinator session is not running, returns ok=false with a clear
 * error message and never invokes sendMessage.
 */
export async function sendToSystemCoordinator(
  message: string,
  opts?: { fromAgent?: string; cwd?: string; deliverAtMs?: number; queueGuard?: import("./outbox").LocalQueueGuard; watchdogNotice?: import("./outbox").WatchdogNotice; autoprompt?: import("./outbox").AutopromptNotice; peerSend?: PeerEnqueueOptions; noPassthrough?: boolean; raw?: boolean; systemCommandTarget?: string },
  probeOptions?: import("./peers/send-frame").FileBodyOptions,
): Promise<{ ok: boolean; exitCode: number; stdout: string; stderr: string }> {
  const { IB_COORDINATOR_SESSION } = await import("./coordinator");
  // Remote enqueue probes the delivery pane under its own bounded deadline.
  async function sessionRunning() {
    if (!probeOptions) return systemCoordinatorHasSessionFn(IB_COORDINATOR_SESSION);
    const { waitForIO } = await import("./peers/send-frame");
    const probe = new AbortController();
    const signal = probeOptions.signal ? AbortSignal.any([probeOptions.signal, probe.signal]) : probe.signal;
    try { return await waitForIO({ ...probeOptions, signal }, () => systemCoordinatorHasSessionFn(IB_COORDINATOR_SESSION, signal)); }
    finally { probe.abort(); }
  }
  if (!opts?.peerSend && !await sessionRunning()) {
    return {
      ok: false,
      exitCode: 1,
      stdout: "",
      stderr:
        "System coordinator is not running. Start it from the dashboard (`ib watch`) or by selecting it there.",
    };
  }

  const cwd = opts?.cwd ?? process.cwd();
  const syntheticAgent = buildSystemCoordinatorAgent(IB_COORDINATOR_SESSION, cwd);
  const { sendMessage } = await import("./ib-commands");
  const { getCoordinatorHome } = await import("./coordinator");
  // The system coordinator has no agent dir and no per-agent watchdog, so its
  // outbox queue + delivery lock live in the coordinator home. Routing every
  // coordinator send (CLI `ib send @system`, watchdog `@system` notifications,
  // and the dashboard coordinator send dialog) through this one queue + lock
  // serializes all writes to the `ib-coordinator` tmux session so they can't
  // interleave. There is no central dispatcher — the lock is keyed to the
  // single coordinator session, exactly mirroring the per-agent design.
  const sendOpts = {
    ...opts,
    cwd,
    outboxDir: getCoordinatorHome(),
  };
  const result = await sendMessage(syntheticAgent, message, sendOpts);

  if (result.ok) {
    return { ok: true, exitCode: 0, stdout: opts?.deliverAtMs ? "Scheduled for system coordinator" : "Sent to system coordinator", stderr: "" };
  }
  return result;
}

/**
 * Resolve the target directory for `ib merge <agent-id>` based on the caller's cwd.
 *
 * Three branches:
 *   1. cwd is the system coordinator home (~/.itsybitsy/ or under it) — returns
 *      `agent.repoPath` so the merge lands in the agent's owning repo. This lets
 *      the system coordinator merge agents across all registered repos.
 *   2. cwd is inside `agent.repoPath` — returns cwd unchanged. The user is in
 *      their own repo (possibly on a feature branch they want to merge into).
 *   3. cwd is anything else — returns an error. Refuses to silently substitute
 *      because a sibling-repo or unrelated cwd almost certainly means the user
 *      meant to merge into the agent's repo from somewhere else, but proceeding
 *      with `agent.repoPath` would mask the mistake.
 *
 * Paths are compared after `realpathSync` so symlinked $HOME (common on macOS)
 * doesn't cause a silent miss. Falls back to `resolve()` when realpath fails
 * (path may not exist on disk for some reason — defensive).
 */
export function resolveMergeTargetDir(
  agent: Agent,
  cwd: string,
): { ok: true; targetDir: string } | { ok: false; error: string } {
  const { realpathSync } = require("fs") as typeof import("fs");
  const { resolve } = require("path") as typeof import("path");
  const { getCoordinatorHome } = require("./coordinator") as typeof import("./coordinator");

  const canonical = (p: string): string => {
    try { return realpathSync(p); } catch { return resolve(p); }
  };

  const resolvedCwd = canonical(cwd);
  const resolvedRepo = canonical(agent.repoPath);
  const resolvedHome = canonical(getCoordinatorHome());

  if (resolvedCwd === resolvedHome || resolvedCwd.startsWith(resolvedHome + "/")) {
    return { ok: true, targetDir: agent.repoPath };
  }

  if (resolvedCwd === resolvedRepo || resolvedCwd.startsWith(resolvedRepo + "/")) {
    return { ok: true, targetDir: cwd };
  }

  return {
    ok: false,
    error: `Refusing to merge: cwd is not inside agent's repo (${agent.repoPath}). cd into the repo, or use the per-repo coordinator.`,
  };
}

/**
 * Parse the arguments after `ib merge`: the agent id (first non-flag
 * argument), `--keep` (the normal rebase + merge, but leave the agent running
 * — see `mergeAgent`'s `MergeAgentOptions`), and `--force` (accepted for
 * compatibility with the bash `ib`; the native merge never prompts, so it is a
 * no-op). Flags may appear on either side of the id. Anything else is
 * collected in `unknown` so the caller can warn and ignore it.
 */
export function parseMergeArgs(
  rest: string[],
): { agentId: string | undefined; keep: boolean; unknown: string[] } {
  let agentId: string | undefined;
  let keep = false;
  const unknown: string[] = [];
  for (const arg of rest) {
    if (arg === "--keep") {
      keep = true;
    } else if (arg === "--force") {
      // no-op: kept so existing `ib merge <id> --force` invocations still work
    } else if (agentId === undefined && !arg.startsWith("-")) {
      agentId = arg;
    } else {
      unknown.push(arg);
    }
  }
  return { agentId, keep, unknown };
}

/** Require an agent ID argument, find it, or exit with error. */
export async function requireAgent(idArg: string | undefined, repos: RepoEntry[], purpose: "agent" | "rehire" = "agent"): Promise<Agent> {
  if (!idArg) {
    console.error("Usage: ib <command> <agent-id>");
    process.exit(1);
  }
  const { agent, error } = await resolveAgentTarget(idArg, repos, process.cwd(), purpose);
  if (!agent) {
    console.error(error ?? `Agent not found: ${idArg}`);
    process.exit(1);
  }
  return agent;
}

/** The exact caller ID needs no registry lookup. Resolve other --id spellings
 * the same way as ordinary CLI addresses, including their repository scope. */
async function requireActingAgent(id: string, caller: ResolvedCallerContext | null) {
  if (caller && id === caller.meta.id) return { id, repoPath: caller.repoPath, agentDir: caller.agentDir };
  const agent = await requireAgent(id, await listRepos());
  if (caller && (agent.id !== caller.meta.id || !sameRepoPath(agent.repoPath, caller.repoPath))) {
    console.error("Error: agents can only act as themselves; drop --id");
    process.exit(1);
  }
  const agentDir = agent.storageDir ?? join(runtimeNames.runtimeDir(agent.repoPath), agent.archived ? "archive" : "agents", agent.id);
  return { id: agent.id, repoPath: agent.repoPath, agentDir };
}

/**
 * True when `args` (excluding the command itself at index 0) contains a help flag.
 * Used at the top of each command case block to print a per-command usage string
 * and return, before the command's normal argument parsing runs.
 */
export function hasHelpFlag(args: string[]): boolean {
  return args.slice(1).some((a) => a === "--help" || a === "-h");
}

/**
 * Per-command usage strings. Looked up by the command keyword as it appears
 * after `ib` (e.g. "new-agent", "send", "team add"). Each entry is the full
 * text to print when the user passes --help / -h.
 *
 * Sub-grouped commands (team, hooks, config) have both an outer entry (e.g.
 * "team") and per-subcommand entries (e.g. "team add"). The dispatcher in
 * main() picks the most specific available match.
 */
const COMMAND_HELP: Record<string, string> = {
  usage: "Usage: ib usage <scan|sync|web>\n  Scan, sync, or browse historical token usage.",
  "usage web":
    "Usage: ib usage web [--port <0–65535>] [--unit tokens|usd]\n" +
    "  Serve a read-only dashboard on 127.0.0.1. Omit the port to let the OS choose.\n" +
    "  --unit opens it showing tokens (default) or list-price US dollars; the page's\n" +
    "  Tokens/Dollars toggle and its U key switch between them.",
  "usage sync": "Usage: ib usage sync\n  Publish the last local scan and pull paired installs' latest snapshots through ib watch,\n  without asking them to scan.",
  "usage scan":
    "Usage: ib usage scan [--peers] [--json] [--repo <repo>] [--since YYYY-MM-DD] [--timezone <IANA zone>]\n" +
    "                     [--session-root <harness>=<path>] [--rescan]\n" +
    "  Import local usage history into ~/.itsybitsy/usage/index.sqlite and publish it for paired peers.\n" +
    "  With --peers, use ib watch to request default local scans from currently connected peers,\n" +
    "  then fetch each peer's new snapshot for ib usage web. Other scan flags apply locally.\n" +
    "  Repeat --repo or --session-root to select multiple repositories or add session roots.\n" +
    "  Harnesses: claude, codex, agy. The reporting timezone defaults to America/Chicago.",
  add:
    "Usage: ib add [path] [name]\n" +
    "  Register a repo. Defaults to the current working directory.\n" +
    "  The name defaults to the folder's name. Repo names are unique (ignoring\n" +
    "  case), so give another name when that one is already registered.",
  clone:
    "Usage: ib clone <git-url> [subfolder]\n" +
    "  Clone an HTTPS or SSH repo under repos.cloneRoot (default: ~/Developer)\n" +
    "  and register it. The optional subfolder is relative to that root.\n" +
    "  The URL's final folder name, minus .git, names the checkout and registry\n" +
    "  entry. It must be a valid repo name (1-64 letters, digits, hyphens or underscores).\n" +
    "  For private repos, configure a Git credential helper or SSH key before cloning.",
  remove:
    "Usage: ib remove <path|name>\n" +
    "  Unregister a previously added repo by absolute path or display name.",
  list:
    "Usage: ib list [--repo <name|path>] [--manager <id>] [--status <state> [--show-empty]] [--json] [--no-peers] [--verbose|-v]\n" +
    "  Aliases: ls\n" +
    "  List repos and their agents, including connected peers reported by ib watch.\n" +
    "  --repo <name|path>\n" +
    "                  Only show agents in the given repo, here and on connected peers\n" +
    "  --manager <id>  Only show descendants of the given local manager\n" +
    "  --status <state>\n" +
    "                  Only show agents in the given state, and only repos that have\n" +
    "                  one. States: creating, running, waiting, complete, compacting,\n" +
    "                  rate_limited, api_error, api_terms, api_safeguard, stopped,\n" +
    "                  merging, restarting, op_stuck, unknown.\n" +
    "                  The list shows an unknown state as running, so running includes it\n" +
    "  --show-empty    With --status, also show repos without a matching agent\n" +
    "  --json          Emit machine-readable JSON\n" +
    "  --no-peers      Only show local agents\n" +
    "  --verbose, -v   Print warnings about unreadable agent dirs",
  "list-repos":
    "Usage: ib list-repos [--json | --md]\n" +
    "  Alias: repos\n" +
    "  List the registered repos (name, path and notes) without their agents.\n" +
    "  Plain text and --md show the display name: the nickname when one is set,\n" +
    "  else the registry name. Notes are the ones `ib notes` and the ib watch\n" +
    "  info panel edit; plain text prints them indented under their repo.\n" +
    "  --json          Emit machine-readable JSON: name (the registry name),\n" +
    "                  nickname, path, notes (nickname and notes are null when unset)\n" +
    "  --md            Emit a Markdown table of name, path and notes",
  state:
    "Usage: ib state [--manager <id>] [--json] [--verbose|-v] [--cleanup [--dry-run]]\n" +
    "  List agents with PID/liveness diagnostics and orphan detection.\n" +
    "  --manager <id>  Only show children of the given manager agent\n" +
    "  --json          Emit machine-readable JSON\n" +
    "  --verbose, -v   Print warnings about unreadable agent dirs\n" +
    "  --cleanup       Kill orphan tmux sessions and processes\n" +
    "  --dry-run       Only valid with --cleanup; print what would be killed",
  check:
    "Usage: ib check [--repo <name|path>] [--json]\n" +
    "  Report local installation health (read-only). Run outside agent sandboxes.\n" +
    "  --repo          Only check the selected registered repo\n" +
    "  --json          Emit machine-readable JSON",
  watch:
    "Usage: ib watch\n" +
    "  Launch the interactive TUI dashboard. Requires tmux.",
  bounce:
    "Usage: ib bounce\n" +
    "  Ask ib watch to quit the way Ctrl+C does, 5 seconds later, so bounce.sh\n" +
    "  rebuilds ib and relaunches it. Refuses unless exactly one ib watch is\n" +
    "  running and bounce.sh started it. The system coordinator is stopped and\n" +
    "  then resumed; its next session is told it was bounced and is sent\n" +
    "  \"ib watch has restarted after a bounce\". Per-repo coordinators keep\n" +
    "  running.",
  watchdog:
    "Usage: ib watchdog <agent-id>\n" +
    "  Run the per-agent watchdog loop for an agent. Internal — used by the\n" +
    "  agent lifecycle; not normally invoked by users.",
  agents:
    "Usage: ib agents [--repo <name|path>] [--no-peers] [--verbose|-v]\n" +
    "  Aliases: tree\n" +
    "  Show a tree of agents with state, age, model, and prompt summary,\n" +
    "  including connected peers reported by ib watch.\n" +
    "  --repo <name|path>\n" +
    "                  Only show agents in the given repo, here and on connected peers\n" +
    "  --no-peers      Only show local agents\n" +
    "  --verbose, -v   Print warnings about unreadable agent dirs",
  look:
    "Usage: ib look <agent-id> [--lines N] [--all] [--follow]\n" +
    "  Show an agent's live tmux pane contents.\n" +
    "  --lines N       Capture the last N lines (default 100, watchdog range 1..10000)\n" +
    "  --all           Capture up to 10000 lines (takes precedence over --lines)\n" +
    "  --follow        Follow output read-only (Ctrl+b d for tmux, Ctrl+C for watchdog snapshots)",
  status:
    "Usage: ib status [<agent-id>]\n" +
    "  Show an agent's git log and working-tree status. With no id, infers the\n" +
    "  agent from the current working directory.",
  diff:
    "Usage: ib diff [<agent-id>] [--stat]\n" +
    "  Show an agent's git diff against its parent branch. With no id, infers\n" +
    "  the agent from the current working directory; if there is no agent\n" +
    "  context, diffs the current branch against its merge-base.\n" +
    "  --stat          Show a diffstat summary instead of the full diff",
  log:
    'Usage: ib log [--id <agent-id>] [--quiet|-q] "message"\n' +
    "  Append a line to an agent's log file.\n" +
    "  --id <id>       Target agent id (defaults to the calling agent)\n" +
    "  --quiet, -q     Do not also echo the message to stdout",
  "parse-state":
    "Usage: ib parse-state [file] [-v|--verbose]\n" +
    "  Parse agent state from a tmux capture (file path or piped stdin).\n" +
    "  -v, --verbose   Also print the matched reason",
  info:
    "Usage: ib info <agent-id>\n" +
    "  Show an agent's metadata (id, repo, state, model, type, worktree, etc.).",
  questions:
    "Usage: ib questions [--all|-a]\n" +
    "  Alias: q\n" +
    "  Show pending agent questions across all repos.\n" +
    "  --all, -a       Include already-acknowledged questions",
  send:
    "Usage: ib send [--from <id>] <target> [-f|--file <path>] [--attach <file>]... [message...]\n" +
    "  Send a message to an agent, the system coordinator, a repo coordinator,\n" +
    "  or a team. If no inline message and no -f file is given, the message body\n" +
    "  is read from stdin.\n" +
    "  --attach <file>  Copy a file for local or paired remote recipients (repeatable)\n" +
    "  --from <id>     Set the sender (agents use their own ID)\n" +
    "  -f, --file <p>  Read the message body from a file (wins over stdin)\n" +
    "\n" +
    "Targets:\n" +
    "  @system                System coordinator\n" +
    "  @coordinator           Own repo's coordinator (cwd-detected)\n" +
    "  @<repo>                A repo's coordinator\n" +
    "  @<repo>/<agent-id>     A specific agent in a specific repo\n" +
    "  @<team>                Every member of a team\n" +
    "  <agent-id>             Exact id or nickname, preferring the caller's repo\n" +
    "  <machine>/<agent>      Unique on the named machine\n" +
    "  <machine>/<repo>/<agent>  Exact registered repo on that machine\n" +
    "  <machine>/@system      System coordinator on that machine\n" +
    "  <machine>/@<repo>      Repo coordinator on that machine",
  nickname:
    "Usage: ib nickname <agent-id> [<new-nickname> | --clear]\n" +
    "  Set, clear, or show the nickname of an agent on this machine. Setting runs\n" +
    "  the same checks as N in ib watch. With no third arg, prints the current\n" +
    "  nickname.\n" +
    "  --clear         Remove the existing nickname (an empty \"\" does the same,\n" +
    "                  as an empty N entry does)",
  retire:
    "Usage: ib retire <agent-id> [--force]\n" +
    "  For a paired machine use <machine>/<agent> or <machine>/<repo>/<agent>.\n" +
    "  Retire an agent: stop it and archive its directory. Removes the tmux\n" +
    "  session and git worktree.\n" +
    "  --force         Skip confirmation prompts",
  move:
    "Usage: ib move <agent> <machine> [--check | --commits]\n" +
    "  Move an agent between this machine and a paired one, in either\n" +
    "  direction: <agent> is an agent here, or <machine>/<agent> or\n" +
    "  <machine>/<repo>/<agent> on a paired machine, and <machine> is where it\n" +
    "  would go. One end must be this machine. The machine that has the agent\n" +
    "  checks the agent (a Claude agent with its own worktree and session, no\n" +
    "  active sub-agents, a merge base with the repo's merge base branch); the\n" +
    "  other checks it can take it (the same registered repo, the agent type,\n" +
    "  the id free, history it shares with the agent's). Any problem stops the move, and every one is\n" +
    "  printed. A move pauses the agent where it is, carries a snapshot of\n" +
    "  it, its Claude session and commits over the peer link (no push or\n" +
    "  pull), rehires it on the other machine, and only then retires the\n" +
    "  paused copy. A move that does not land leaves the agent paused where\n" +
    "  it was: ib resume starts it, or move it again; when the outcome is\n" +
    "  unknown, the message says what to check. Git-ignored files do not\n" +
    "  travel, and work a retirement would lose (a rebase under way, submodule\n" +
    "  changes, ...) stops the move. Needs ib watch running here.\n" +
    "  --check         Check only, and change nothing\n" +
    "  --commits       Check, then carry the agent's commits to the machine that\n" +
    "                  would receive it, as a git bundle over the peer link (no\n" +
    "                  push or pull); it keeps them as refs/itsybitsy/incoming/<id>.\n" +
    "                  The carry goes ahead even when the check finds problems\n" +
    "                  that would stop the move itself (a running agent, say):\n" +
    "                  those are printed after its result. Only a missing\n" +
    "                  shared commit stops it.\n" +
    "  --              Every word after it is an operand (a machine name that\n" +
    "                  starts with -)",
  rehire:
    "Usage: ib rehire <agent-id>\n" +
    "  Reconstruct a retired or merged agent and resume its original session.\n" +
    "  Accepts an exact agent ID or nickname as agent, machine/agent, or machine/repo/agent.",
  nuke:
    "Usage: ib nuke <agent-id>\n" +
    "  Kill an agent AND archive its directory. Removes the tmux session and\n" +
    "  git worktree.",
  "merge-check":
    "Usage: ib merge-check <agent-id>\n" +
    "  Check whether an agent's branch would merge cleanly into the repo's merge\n" +
    "  base branch (main, or the one set in ib watch's Info panel), whichever\n" +
    "  branch is checked out. A worker of a coordinator that has no worktree is\n" +
    "  checked against the repo's checked-out commit. Does not perform the merge.",
  merge:
    "Usage: ib merge <agent-id> [--force] [--keep]\n" +
    "  For a paired machine use <machine>/<agent> or <machine>/<repo>/<agent>.\n" +
    "  Merge an agent's branch into the branch checked out here (for a paired\n" +
    "  machine, in its own checkout of the repo) and close the agent. When that\n" +
    "  is the repo's merge base branch (the one set in ib watch's Info panel,\n" +
    "  else main or master) and the repo has remotes, it is first pulled as\n" +
    "  `ib pull` does; a failed pull stops the merge.\n" +
    "  --force         Accepted for compatibility (no-op; the native merge never prompts)\n" +
    "  --keep          Merge exactly as above (same checks, rebase and merge;\n" +
    "                  fails the same way on conflict) but leave the agent running\n" +
    "                  on its rebased branch: no teardown. Run it again later to\n" +
    "                  land newer commits, or `ib merge <agent-id>` to close.",
  resume:
    "Usage: ib resume <agent-id> [--force]\n" +
    "  For a paired machine use <machine>/<agent> or <machine>/<repo>/<agent>.\n" +
    "  Resume a stopped agent in its existing worktree.\n" +
    "  Warning! For a local repo coordinator, resume resets it without\n" +
    "  confirmation, even when running, just like R in ib watch. The reset\n" +
    "  always tears down the coordinator and all its descendants, discards\n" +
    "  its grants and queued messages, and starts a new conversation.\n" +
    "  To refresh policy and keep the saved session and grants, use\n" +
    "  ib sandbox refresh <agent-id>.\n" +
    "  --force         Accepted for compatibility (no-op)",
  respawn:
    "Usage: ib respawn [<agent-id>]\n" +
    "  Alias: restart\n" +
    "  Restart an agent's Claude session in-place. With no id, infers the agent\n" +
    "  from the current working directory (backs the /respawn slash command).\n" +
    "  Pass @system to restart the system coordinator.",
  "new-agent":
    "Usage: ib new-agent [--type <type>] [--model <model>] [--effort <level>] [--manager <id>] [--name <name>]\n" +
    "                    [--repo <name|path>] [--spawned-by <id> [--spawned-by-repo <path>]]\n" +
    '                    [--no-worktree]\n' +
    '                    [-f|--file|--prompt-file <path>] ["prompt..."]\n' +
    "  Alias: new\n" +
    "  Spawn a new agent. The prompt may be supplied positionally, via -f/--file,\n" +
    "  or piped on stdin.\n" +
    "  --type <type>          Agent type (see `ib list-types`)\n" +
    "  --model <m>            Model selector, e.g. claude:opus or codex:gpt-5-codex\n" +
    "  --effort <level>       Reasoning effort: low|medium|high|xhigh|max (default: xhigh)\n" +
    "  --manager <id>         Parent manager agent id\n" +
    "  --name <n>             Optional human-readable agent name\n" +
    "  --repo <name|path>     Target repo (defaults to cwd-matched repo)\n" +
    "  --no-worktree          Do not create a git worktree\n" +
    "  -f, --file <path>      Read prompt body from a file",
  acknowledge:
    "Usage: ib acknowledge <question-id>\n" +
    "  Acknowledge a pending agent question by id. (`ib ack` is a different\n" +
    "  command: it acknowledges a sub-agent.)",
  ack:
    "Usage: ib ack [agent-id]\n" +
    "  Acknowledge a waiting or complete agent you manage or spawned. A repo\n" +
    "  coordinator can also target any agent in its repo. @system can target\n" +
    "  any agent in any registered repo. Primary Claude and human shells can\n" +
    "  acknowledge their top-level agents.\n" +
    "  Omit agent-id to acknowledge eligible agents you manage or spawned in\n" +
    "  the current repo, or your top-level agents as primary. @system scans\n" +
    "  all registered repos for its own spawns.\n" +
    "  Acknowledgement silences automatic notices until the agent’s state\n" +
    "  changes. Scheduled auto-retirement still applies.",
  ask:
    'Usage: ib ask [--id <agent-id>] "question"\n' +
    "  Ask the user a question from an agent context. The question may be passed\n" +
    "  positionally or piped on stdin.\n" +
    "  --id <id>       Agent id (defaults to the calling agent)",
  "init-types":
    "Usage: ib init-types [--check]\n" +
    "  Alias: init-agent-types\n" +
    "  Populate ~/.itsybitsy/agent-types/ with the built-in agent type files.\n" +
    "  Existing files are not overwritten.\n" +
    "  --check         Do not write; compare each local layer file against the\n" +
    "                  embedded default and print the paths:/sandbox: floor\n" +
    "                  entries missing locally. Exits 1 when anything differs.",
  "list-types":
    "Usage: ib list-types\n" +
    "  Alias: list-agent-types\n" +
    "  List available agent types with whether they are spawnable and whether\n" +
    "  they may spawn children.",
  "show-type":
    "Usage: ib show-type <name> [--json]\n" +
    "  Alias: show-agent-type\n" +
    "  Print the full definition for a single agent type: description, flags,\n" +
    "  allow/deny tool lists, and the prompt body. The `inherits:` chain is\n" +
    "  resolved before display. Layer files (_all.md, _non_coordinator.md) are\n" +
    "  applied at spawn time and are NOT shown here — inspect them directly\n" +
    "  with `ib show-type _all` / `ib show-type _non_coordinator`.\n" +
    "  --json          Emit machine-readable JSON",
  "list-models":
    "Usage: ib list-models [--json]\n" +
    "  Alias: models\n" +
    "  List known <cli>:<model> selectors grouped by CLI.\n" +
    "  --json          Emit machine-readable JSON",
  config:
    "Usage: ib config <subcommand> [args...]\n" +
    "  list, ls              List all config keys with values\n" +
    "  get <key>             Get a config value\n" +
    "  set <key> <value>     Set a scalar config value\n" +
    "  add <key> <value>     Add a value to an array config key\n" +
    "  remove <key> <value>  Remove a value from an array config key\n" +
    "  unset <key>           Remove a key, reverting to default",
  "config list":
    "Usage: ib config list\n" +
    "  Alias: ib config ls\n" +
    "  Print every known config key with its current value and source.\n" +
    "  Tokens and API keys show as (configured), never their value.",
  "config get":
    "Usage: ib config get <key>\n" +
    "  Print the current value of a config key.",
  "config set":
    "Usage: ib config set <key> <value>\n" +
    "  Set a scalar config value. Use `ib config add` for array-typed keys.",
  "config add":
    "Usage: ib config add <key> <value>\n" +
    "  Append a value to an array-typed config key.",
  "config remove":
    "Usage: ib config remove <key> <value>\n" +
    "  Remove a value from an array-typed config key.",
  "config unset":
    "Usage: ib config unset <key>\n" +
    "  Remove a key from the user config file, reverting to its built-in default.",
  hooks:
    "Usage: ib hooks <subcommand>\n" +
    "  install                Install safety hooks (~/.claude/settings.json)\n" +
    "  uninstall              Uninstall safety hooks\n" +
    "  status                 Show safety-hook installation status\n" +
    "  intercept-install      Install the intercept hook\n" +
    "  intercept-uninstall    Uninstall the intercept hook\n" +
    "  intercept-status       Show intercept-hook installation status\n" +
    "\n" +
    "Internal hook entrypoints for agent CLIs:\n" +
    "  intercept-task, session-start, main-path, inject-status, inject-timestamp,\n" +
    "  statusline,\n" +
    "  codex-pre-tool-use, codex-session-start, codex-user-prompt-submit, codex-stop,\n" +
    "  codex-pre-model-request,\n" +
    "  agy-pre-tool-use, agy-pre-invocation, agy-stop",
  "hooks install":
    "Usage: ib hooks install\n" +
    "  Install the safety hooks block into ~/.claude/settings.json.",
  "hooks uninstall":
    "Usage: ib hooks uninstall\n" +
    "  Remove the safety hooks block from ~/.claude/settings.json.",
  "hooks status":
    "Usage: ib hooks status\n" +
    "  Show whether the safety hooks are installed.",
  "hooks intercept-install":
    "Usage: ib hooks intercept-install\n" +
    "  Install the intercept (PreToolUse on Task) hook into ~/.claude/settings.json.",
  "hooks intercept-uninstall":
    "Usage: ib hooks intercept-uninstall\n" +
    "  Remove the intercept hook from ~/.claude/settings.json.",
  "hooks intercept-status":
    "Usage: ib hooks intercept-status\n" +
    "  Show whether the intercept hook is installed.",
  "hooks intercept-task":
    "Usage: ib hooks intercept-task\n" +
    "  Internal: PreToolUse hook entrypoint for Task tool calls. Reads JSON from\n" +
    "  stdin, writes a permission decision to stdout.",
  "hooks session-start":
    "Usage: ib hooks session-start [<agent-id>]\n" +
    "  Internal: SessionStart hook entrypoint. Injects role-specific context\n" +
    "  into the new Claude session.",
  "hooks main-path":
    "Usage: ib hooks main-path\n" +
    "  Internal: PreToolUse hook for the primary Claude session — blocks the\n" +
    "  user's main Claude from operating inside agent worktrees.",
  "hooks inject-status":
    "Usage: ib hooks inject-status [--full|--if-changed|--brief] [--visible]\n" +
    "  Internal: UserPromptSubmit hook that injects a brief agents-status\n" +
    "  summary into the primary Claude's context.",
  "hooks inject-timestamp":
    "Usage: ib hooks inject-timestamp\n" +
    "  Internal: hook entrypoint that injects a current-timestamp marker.",
  "hooks statusline":
    "Usage: ib hooks statusline <agent-id>\n" +
    "  Internal: Claude Code statusLine command for sessions ib launches. Records\n" +
    "  the input's rate_limits for the ib watch usage display, then prints the\n" +
    "  user's own statusline.",
  "hooks codex-pre-tool-use":
    "Usage: ib hooks codex-pre-tool-use <agent-id> [--dry-run]\n" +
    "  Internal: codex PreToolUse hook entrypoint. --dry-run is used by the\n" +
    "  spawn-time precheck.",
  "hooks codex-session-start":
    "Usage: ib hooks codex-session-start <agent-id> [--dry-run]\n" +
    "  Internal: codex SessionStart hook entrypoint. --dry-run is used by the\n" +
    "  spawn-time precheck.",
  "hooks codex-user-prompt-submit":
    "Usage: ib hooks codex-user-prompt-submit <agent-id> [--dry-run]\n" +
    "  Internal: codex UserPromptSubmit hook entrypoint. Writes running state.\n" +
    "  --dry-run is used by the spawn-time precheck.",
  "hooks codex-stop":
    "Usage: ib hooks codex-stop <agent-id> [--dry-run]\n" +
    "  Internal: codex Stop hook entrypoint. --dry-run is used by the spawn-time\n" +
    "  precheck.",
  "hooks codex-pre-model-request":
    "Usage: ib hooks codex-pre-model-request @system [--dry-run]\n" +
    "  Internal: refreshes Telegram typing before the system coordinator's model requests.",
  "hooks agy-pre-tool-use":
    "Usage: ib hooks agy-pre-tool-use <agent-id> [--dry-run]\n" +
    "  Internal: Antigravity (agy) PreToolUse hook entrypoint. Deny-by-default\n" +
    "  gate. --dry-run is used by the spawn-time precheck.",
  "hooks agy-pre-invocation":
    "Usage: ib hooks agy-pre-invocation <agent-id> [--dry-run]\n" +
    "  Internal: agy PreInvocation hook entrypoint. Writes running state,\n" +
    "  captures the conversation id, touches the heartbeat. --dry-run is used by\n" +
    "  the spawn-time precheck.",
  "hooks agy-stop":
    "Usage: ib hooks agy-stop <agent-id> [--dry-run]\n" +
    "  Internal: agy Stop hook entrypoint. --dry-run is used by the spawn-time\n" +
    "  precheck.",
  team:
    "Usage: ib team <subcommand> [args...]\n" +
    "  create <name>             Create an empty team\n" +
    "  add <name> <agent-id>     Add an agent to a team\n" +
    "  remove <name> <agent-id>  Remove an agent from a team\n" +
    "  list                      List all teams with member counts\n" +
    "  delete <name>             Delete a team",
  "team create":
    "Usage: ib team create <name>\n" +
    "  Create a new empty team.",
  "team add":
    "Usage: ib team add <name> <agent-id>\n" +
    "  Add an agent to an existing team.",
  "team remove":
    "Usage: ib team remove <name> <agent-id>\n" +
    "  Remove an agent from a team.",
  "team list":
    "Usage: ib team list\n" +
    "  List every team with its member count.",
  "team delete":
    "Usage: ib team delete <name>\n" +
    "  Delete a team. Does not affect the agents themselves.",
  roster:
    "Usage: ib roster <name>\n" +
    "  List a team's members with their repo and current state.",
  peer:
    "Usage: ib peer <subcommand> [args...]\n" +
    "  id                 Print this install's peer id\n" +
    "  list               List paired peers\n" +
    "  remove <name|id>   Remove a paired peer\n" +
    "  attach <peer>/[<repo>/]<agent>\n" +
    "                     Open a paired peer's agent tmux session in this terminal\n" +
    "  Pairing happens in ib watch. The system coordinator can run ib peer list.",
  "peer id":
    "Usage: ib peer id\n" +
    "  Print this install's peer id (64 hex characters) on one line. Creates the\n" +
    "  key in ~/.itsybitsy/peer/secret.key if it is missing.",
  "peer list":
    "Usage: ib peer list\n" +
    "  List paired peers with their display name, machine name, public id and\n" +
    "  pairing time. Use a name from MACHINE in ib send <machine>/@system.\n" +
    "  Run ib list to see agents on connected peers.",
  "peer remove":
    "Usage: ib peer remove <name|id>\n" +
    "  Remove a paired peer by its exact full id or exact name. A name that\n" +
    "  several peers share removes nothing; their ids are listed instead.\n" +
    "  Removal is one-sided: the other install keeps this one until it removes it.",
  "peer attach":
    "Usage: ib peer attach <peer>/[<repo>/]<agent>\n" +
    "  Attach this terminal to an agent's tmux session on a paired peer, with\n" +
    "  full input: anything you type reaches that tmux client. <peer> is the\n" +
    "  peer's name or full id; name <repo> when two agents share the id.\n" +
    "  Goes through the ib watch that owns the peer endpoint, which must be\n" +
    "  connected to the peer. Leave with the remote tmux's detach key (inside a\n" +
    "  local tmux window, press the prefix twice). In ib watch, C on a remote\n" +
    "  agent opens this in a new tmux session.",
  "export-logs":
    "Usage: ib export-logs [<machine>] [--out <dir>]\n" +
    "  Copy the ib watch logs and any coordinator status files\n" +
    "  (system-coordinator-state.json, telegram-name-status.json) from this\n" +
    "  machine and every paired peer into one directory, as they are, with an\n" +
    "  export.txt of names, ids, versions, sizes, times and errors.\n" +
    "  <machine>      Only this paired peer: its name or full id. Names compare\n" +
    "                 in clean form: macbook-pro and \"MacBook Pro\" are the same\n" +
    "  --out <dir>    Write here (created, or an empty directory) instead of\n" +
    "                 ~/.itsybitsy/log-exports/<UTC stamp>/\n" +
    "  Peers are fetched by this machine's ib watch over the trusted link; without\n" +
    "  it, only this machine's files are copied. Exits 1 when this machine's copy\n" +
    "  failed, peers.json could not be read, or any peer was not fetched.\n" +
    "  Agents cannot run it, except the system coordinator.",
  push:
    "Usage: ib push <repo-id>\n" +
    "  Push the repo's merge base branch (the one set in ib watch's Info panel,\n" +
    "  else main or master) to every configured remote.\n" +
    "  Each remote is attempted independently — read-only remotes are\n" +
    "  reported but do not stop pushes to the others.\n" +
    "  <repo-id>       Registered repo name, nickname, or absolute path",
  pull:
    "Usage: ib pull <repo-id> [--interactive]\n" +
    "  Fetch the remote that the repo's merge base branch (the one set in ib\n" +
    "  watch's Info panel, else main or master) tracks, or every configured\n" +
    "  remote when it tracks none, and bring the branch, which must be checked\n" +
    "  out, up to it: fast-forward when possible, otherwise\n" +
    "  git rebase --rebase-merges, which keeps merge commits. Never forces, and\n" +
    "  never rebases away commits another remote's branch had when last fetched.\n" +
    "  Does nothing if the working tree has uncommitted changes. A rebase that\n" +
    "  hits conflicts is aborted and the branch left as it was.\n" +
    "  <repo-id>       Registered repo name, nickname, or absolute path\n" +
    "  --interactive   On conflicts, leave the rebase in progress, list the\n" +
    "                  conflicted files and print the steps to finish it",
  notes:
    "Usage: ib notes <subcommand> <repo> [text...]\n" +
    "  show <repo>          Print the repo's notes\n" +
    "  set <repo> [text]    Replace the repo's notes (read from stdin when no text)\n" +
    "  clear <repo>         Remove the repo's notes\n" +
    "  <repo> is a registered repo name, nickname, or path. Agents: any agent\n" +
    "  may run show; only coordinators (the system coordinator and per-repo\n" +
    "  coordinators) may run set and clear.",
  "notes show":
    "Usage: ib notes show <repo>\n" +
    "  Print the repo's notes as stored. A repo with no notes prints nothing on\n" +
    "  stdout, \"No notes for <name>\" (its registry name) on stderr, and exits 0.\n" +
    "  <repo>          Registered repo name, nickname, or path",
  "notes set":
    "Usage: ib notes set <repo> [text...]\n" +
    "  Replace the repo's notes with the text: every word after <repo>, -h and\n" +
    "  --help included. With no text, the notes are read from stdin, so\n" +
    "  multi-line notes can come from a quoted heredoc:\n" +
    "    ib notes set <repo> <<'EOF'\n" +
    "    ...\n" +
    "    EOF\n" +
    "  Notes read from stdin have surrounding whitespace trimmed. Empty notes\n" +
    "  are refused: use `ib notes clear <repo>` to remove them.\n" +
    "  <repo>          Registered repo name, nickname, or path",
  "notes clear":
    "Usage: ib notes clear <repo>\n" +
    "  Remove the repo's notes.\n" +
    "  <repo>          Registered repo name, nickname, or path",
  tgallow:
    "Usage: ib tgallow <chat_id>\n" +
    "  Allow a Telegram chat id to interact with itsybitsy.",
  tgdeny:
    "Usage: ib tgdeny <chat_id>\n" +
    "  Remove a Telegram chat id from the allowlist.",
  tgsend:
    "Usage: ib tgsend <text>\n" +
    "  Send a one-shot message to the configured Telegram chat.",
  tgreact:
    "Usage: ib tgreact <emoji> [--message-id <id>]\n" +
    "       ib tgreact --clear [--message-id <id>]\n" +
    "  React to a Telegram message with an emoji from Telegram's documented\n" +
    "  reaction set (e.g. 👍 👎 ❤ 🔥 🎉 😁). Without --message-id, reacts to the\n" +
    "  most recent inbound message. --clear removes the bot's reaction.",
  tgsendfile:
    "Usage: ib tgsendfile <path> [caption] [--photo | --document]\n" +
    "  Send a local file to the configured Telegram chat. Defaults to sending\n" +
    "  as a DOCUMENT (exact bytes preserved). Pass --photo to send as an inline\n" +
    "  photo (Telegram recompresses photos, so use --document for diffs/PNGs you\n" +
    "  need byte-for-byte). Limits: ~10 MB photo, ~50 MB document.",
  tgtyping:
    "Usage: ib tgtyping\n" +
    "  Legacy hook. The watcher now sends Telegram typing actions.",
  "generate-summary":
    "Usage: ib generate-summary <agentDir>\n" +
    "  Internal: regenerate an agent's summary file. Fire-and-forget.",
  "write-pid":
    "Usage: ib write-pid <agent-id> <pid>\n" +
    "  Internal: record an agent's spawned process PID into meta.json. Called\n" +
    "  by start.sh / resume.sh.",
  "write-proxy-pid":
    "Usage: ib write-proxy-pid <agent-id> <pid> <port>\n" +
    "  Internal: record the detached sandbox proxy PID and port.",
  sandbox:
    "Usage: ib sandbox refresh <agent-id> | ib sandbox refresh --all\n" +
    "  Refresh sandbox and path policy from current agent types, keep approved\n" +
    "  grants, and resume the saved session. Target a repo coordinator by id\n" +
    "  to refresh it from _all.md and repo-coordinator.md without resetting it.\n" +
    "  --all skips coordinators and stopped agents, processing the current repo\n" +
    "  in id order and continuing on error. Run from an unsandboxed session\n" +
    "  so the sealed record can be rewritten.",
  "sandbox-collector":
    "Usage: ib sandbox-collector attach --dir <launch-directory> --owner <pid> --agent-log <file>\n" +
    "       ib sandbox-collector serve [--lock-fd <fd>] | status | restart | stop\n" +
    "  attach: internal, run by start.sh/resume.sh outside Seatbelt: register one launch\n" +
    "    with the shared kernel-denial collector, starting one when none is running.\n" +
    "  serve: internal, the shared collector (one per user, one log stream); --lock-fd is\n" +
    "    the daemon.lock fd an attach won and handed over.\n" +
    "  status: whether it runs, its pid, launch count and heartbeat age (STALE when its\n" +
    "    loop has stopped; then end it with kill -9 <pid> and launches start a new one).\n" +
    "  restart: replace the collector; running launches start a new one, which re-adopts\n" +
    "    them (SIGTERM to the collector does the same).\n" +
    "  stop: end collection for every running launch; they are not collected again until\n" +
    "    their agents are resumed.",
  "sandbox-log-stream":
    "Usage: ib sandbox-log-stream --predicate <predicate>\n" +
    "  Internal: own a log stream in a detached session with a collector lifeline pipe.",
  "sandbox-proxy":
    "Usage: ib sandbox-proxy --port <port> --domains <file> --log <file> --agent-log <file> --pid-file <file> --ready-file <file>\n" +
    "  Internal: run one per-agent allowlist proxy. Logs every connection attempt\n" +
    "  to --log; allowlist-denied attempts also append to --agent-log.",
  "sandbox-proxy-launch":
    "Usage: ib sandbox-proxy-launch --port <port> --domains <file> --log <file> --agent-log <file> --pid-file <file> --ready-file <file>\n" +
    "  Internal: detach and health-check one per-agent allowlist proxy.",
  "sandbox-proxy-stop":
    "Usage: ib sandbox-proxy-stop --pid <pid> --port <port> --domains <file> --log <file> --agent-log <file> --pid-file <file> --ready-file <file>\n" +
    "  Internal: stop a per-agent proxy after verifying its invocation.",
  "respawn-self":
    "Usage: ib respawn-self <agent-id>\n" +
    "  Internal: the detached worker launched by `ib respawn` calls this to\n" +
    "  perform the kill+restart from outside the target agent's tmux session.",
  "hook-check-path":
    "Usage: ib hook-check-path <agent-id>\n" +
    "  Internal: PreToolUse hook entrypoint that enforces path isolation. Reads\n" +
    "  JSON from stdin, writes a permission decision to stdout.",
  "hook-status":
    "Usage: ib hook-status <agent-id>\n" +
    "  Internal: Stop hook entrypoint. Detects stuck agents and triggers nudges.",
  "hook-permission-denied":
    "Usage: ib hook-permission-denied <agent-id>\n" +
    "  Internal: hook entrypoint that records permission-denied events to the\n" +
    "  agent log.",
  "hook-mark-running":
    "Usage: ib hook-mark-running <agent-id>\n" +
    "  Internal: hook entrypoint that records that an agent has resumed.",
};

/**
 * Print the help text for a known command and return true. Returns false when
 * no entry exists, so the caller can fall back to top-level usage.
 */
export function printCommandHelp(commandKey: string): boolean {
  const text = COMMAND_HELP[commandKey];
  if (!text) return false;
  console.log(text);
  return true;
}

function printUsage(): void {
  console.log("ib — Cross-repo agent dashboard");
  console.log("");
  console.log("Agent addresses accept an exact id or nickname, machine/agent, or machine/repo/agent.");
  console.log("Bare names prefer the current repo. Remote agents are read-only.");
  console.log("");
  console.log("Registry:");
  console.log("  add [path] [name]   Register a repo (default: cwd; name: the folder's)");
  console.log("  clone <git-url> [subfolder]  Clone under repos.cloneRoot and register the repo");
  console.log("  remove <path>       Unregister a repo");
  console.log("  list, ls            List repos and their agents (--repo <name>, --manager <id>, --status <state>, --show-empty, --json, --no-peers)");
  console.log("  list-repos, repos   List registered repos and their notes, no agents (--json, --md)");
  console.log("  state               List agents with PID/liveness diagnostics + orphan detection (--manager <id>, --json, --cleanup, --dry-run)");
  console.log("  check               Report local installation health (--repo <name|path>, --json)");
  console.log("  push <repo-id>      Push the repo's merge base branch (default main) to every configured remote");
  console.log("  pull <repo-id>      Update the repo's merge base branch (default main) from the remote it tracks, else every remote (fast-forward, else rebase; --interactive)");
  console.log("  notes show <repo>   Print a repo's notes");
  console.log("  notes set <repo> [text]  Replace a repo's notes, from stdin when no text (agents: coordinators only)");
  console.log("  notes clear <repo>  Remove a repo's notes (agents: coordinators only)");
  console.log("");
  console.log("Monitoring:");
  console.log("  watch               Launch TUI dashboard");
  console.log("  watchdog <id>       Run per-agent watchdog");
  console.log("  agents, tree        Show agent trees with states (--repo <name>, --no-peers)");
  console.log("  look <id>           Show agent's live tmux output (--lines N, --all, --follow)");
  console.log("  status <id>         Show agent's git log and status");
  console.log("  diff <id>           Show agent's git diff from parent (--stat)");
  console.log("  log <msg>           Write to agent log (--id <id>, --quiet)");
  console.log("  parse-state [file]  Parse agent state from text (-v for verbose)");
  console.log("  info <id>           Show agent's metadata");
  console.log("");
  console.log("Communication:");
  console.log("  send <id> <msg>     Send to an agent or @<team> (--from <id>, stdin, --attach <file>)");
  console.log("  ask <question>      Ask user a question (--id <agent-id>)");
  console.log("  questions, q        Show pending agent questions (--all)");
  console.log("  acknowledge <qid>   Acknowledge a pending question");
  console.log("");
  console.log("Teams:");
  console.log("  team create <name>  Create an empty team");
  console.log("  team add <name> <id>    Add an agent to a team");
  console.log("  team remove <name> <id> Remove an agent from a team");
  console.log("  team list           List all teams with member counts");
  console.log("  team delete <name>  Delete a team");
  console.log("  roster <name>       List a team's members with repo and state");
  console.log("");
  console.log("Peering:");
  console.log("  peer id             Print this install's peer id");
  console.log("  peer list           List paired peers");
  console.log("  peer remove <name|id>  Remove a paired peer");
  console.log("  move <agent> <machine>       Move an agent to or from a paired machine (--check checks only, --commits carries its commits)");
  console.log("  export-logs [<machine>]  Copy ib watch logs and coordinator status from this machine and its peers (--out <dir>)");
  console.log("  usage scan [--peers] Import local usage history; with --peers, also scan and fetch connected peers");
  console.log("  usage sync           Pull paired installs' latest usage snapshots without rescanning them");
  console.log("  usage web            Browse historical token usage and cost on localhost");
  console.log("");
  console.log("Agent Lifecycle:");
  console.log("  new-agent, new      Spawn a new agent");
  console.log("  retire <id>         Stop and archive an agent without merging");
  console.log("  rehire <id>         Reconstruct and resume a retired or merged agent");
  console.log("  nuke <id>           Kill and archive an agent");
  console.log("  nickname <id> [name]  Set a local agent's nickname (--clear or \"\" clears; no name shows it)");
  console.log("  merge <id> [--keep] Merge agent's work and close it (--keep: land commits, leave it running)");
  console.log("  merge-check <id>    Check if agent is ready to merge");
  console.log("  ack [id]            Silence notices for agents you manage or spawned, or target one you coordinate");
  console.log("  resume <id>         Resume a stopped agent");
  console.log("  respawn [id]        Restart an agent's Claude session in-place (alias: restart)");
  console.log("                      No-arg form infers the agent from cwd — used by the /respawn slash command");
  console.log("  sandbox refresh <id>|--all  Re-derive an agent's sandbox+paths from the current type files and restart it");
  console.log("");
  console.log("Configuration:");
  console.log("  config list         List all config keys with values");
  console.log("  config get <key>    Get a config value");
  console.log("  config set <k> <v>  Set a config value");
  console.log("  init-types [--check] Populate ~/.itsybitsy/agent-types/ with built-in types (--check: diff local vs embedded floor)");
  console.log("  list-types          List available agent types");
  console.log("  show-type <name>    Show full definition for a single agent type");
  console.log("  list-models, models  List known <cli>:<model> selectors");
  console.log("  config add <k> <v>  Add to array config key");
  console.log("  config remove <k> <v> Remove from array config key");
  console.log("  config unset <key>  Unset a config key (revert to default)");
  console.log("");
  console.log("Hooks:");
  console.log("  hooks install       Install safety hooks");
  console.log("  hooks uninstall     Uninstall safety hooks");
  console.log("  hooks status        Show hook installation status");
  console.log("  hooks intercept-install    Install intercept hook");
  console.log("  hooks intercept-uninstall  Uninstall intercept hook");
  console.log("  hooks intercept-status     Show intercept hook status");
  console.log("");
  console.log("Telegram:");
  console.log("  tgallow <chat_id>   Allow a Telegram chat_id");
  console.log("  tgdeny <chat_id>    Remove a Telegram chat_id from the allowlist");
  console.log("  tgsend <text>       Send a message to the configured Telegram chat");
  console.log("  tgreact <emoji>     React to the latest Telegram message (--message-id <id>, --clear)");
  console.log("  tgsendfile <path>   Send a local file to Telegram (--photo | --document, default document)");
  console.log("  tgtyping            Legacy Telegram hook (no-op)");
  // `ib bounce` quits ib watch and restarts the system coordinator, so only
  // the coordinator's help lists it (the PreToolUse hook denies it to other agents).
  if (resolveAgentFromCwd(process.cwd())?.agentId === SYSTEM_AGENT_ID) {
    console.log("");
    console.log("System coordinator:");
    console.log("  bounce              Quit ib watch so bounce.sh rebuilds and relaunches it; resumes this session");
  }
}

type IbCommands = typeof import("./ib-commands");

/**
 * The handlers main() calls once it has parsed a command's arguments and chosen
 * its route (brokers run first and are not in here). Mutable as a test seam:
 * src/test-cli-driver.ts replaces entries so a subprocess test can assert what
 * the parser produced without running the command. Nothing in production writes
 * this object and no flag or environment variable reaches it.
 */
export const cliActions = {
  newAgent: async (...a: Parameters<IbCommands["newAgent"]>) => (await import("./ib-commands")).newAgent(...a),
  sendMessage: async (...a: Parameters<IbCommands["sendMessage"]>) => (await import("./ib-commands")).sendMessage(...a),
  teamSend: async (...a: Parameters<IbCommands["teamSend"]>) => (await import("./ib-commands")).teamSend(...a),
  sendToSystemCoordinator: (...a: Parameters<typeof sendToSystemCoordinator>) => sendToSystemCoordinator(...a),
  retireAgent: async (...a: Parameters<IbCommands["retireAgent"]>) => (await import("./ib-commands")).retireAgent(...a),
  rehireAgent: async (...a: Parameters<IbCommands["rehireAgent"]>) => (await import("./ib-commands")).rehireAgent(...a),
  mergeAgent: async (...a: Parameters<IbCommands["mergeAgent"]>) => (await import("./ib-commands")).mergeAgent(...a),
  nukeAgent: async (...a: Parameters<IbCommands["nukeAgent"]>) => (await import("./ib-commands")).nukeAgent(...a),
  askQuestion: async (...a: Parameters<IbCommands["askQuestion"]>) => (await import("./ib-commands")).askQuestion(...a),
};

/** Read `--repo` for `ib list` and `ib tree`. A path is made absolute here
 * because an agent's watchdog, which answers for it, runs in another directory. */
function parseRepoFilter(args: string[]): string | undefined {
  const index = args.indexOf("--repo");
  if (index === -1) return undefined;
  const repo = args[index + 1];
  if (!repo?.trim() || repo.startsWith("-")) {
    console.error("Error: --repo requires a repo name or path");
    process.exit(1);
  }
  return repo.includes("/") ? resolve(repo) : repo;
}

/** Read `--status` for `ib list`. */
async function parseStatusFilter(args: string[]): Promise<ListOptions["status"]> {
  const index = args.indexOf("--status");
  if (index === -1) return undefined;
  const status = args[index + 1];
  const { AGENT_STATE_NAMES, isAgentState } = await import("./agent-snapshot");
  const valid = `Valid states: ${AGENT_STATE_NAMES.join(", ")}`;
  if (!status?.trim() || status.startsWith("-")) {
    console.error(`Error: --status requires a state. ${valid}`);
    process.exit(1);
  }
  if (!isAgentState(status)) {
    console.error(`Error: unknown state "${status}". ${valid}`);
    process.exit(1);
  }
  return status;
}

// Exported so the root `index.ts` shim can dispatch it. That shim is the entry
// point for AGENTS.md's documented `bun build --compile ... index.ts`, where
// `import.meta.main` is false *here* — see the guard at the bottom of this file.
export async function main() {
  if (command === "--help" || command === "-h" || command === "help") {
    printUsage();
    return;
  }
  if (command === "add-repo") {
    console.error("ib add-repo was renamed to ib clone.");
    process.exit(1);
  }

  // The generated system Codex callbacks authenticate their own launch.
  // Other coordinator commands also check policy after shell expansion.
  let systemCodexCallback = false;
  if (command === "hooks" && args[2] === SYSTEM_AGENT_ID) {
    const { codexHookSubcommand, SYSTEM_CODEX_REGISTERED_EVENTS } = await import("./codex-config");
    systemCodexCallback = SYSTEM_CODEX_REGISTERED_EVENTS.some(event => codexHookSubcommand(event) === args[1]);
  }
  let systemCodexPolicy: typeof import("./hooks/system-codex") | undefined;
  if (command && !systemCodexCallback && resolveAgentFromCwd(process.cwd())?.agentId === SYSTEM_AGENT_ID) {
    const { hasSystemCodexLaunchRecord } = await import("./coordinator");
    if (hasSystemCodexLaunchRecord()) {
      const { localCliCaller } = await import("./peers/send-caller");
      if (await localCliCaller.isSystem()) {
        systemCodexPolicy = await import("./hooks/system-codex");
        await systemCodexPolicy.assertSystemCodexCommand(command, args);
      }
    }
  }

  if (command === "peer") {
    const { assertPeerCommandAccess } = await import("./peers/peer-command");
    await assertPeerCommandAccess(args.slice(1));
  }

  // Per-command help dispatch: `ib <command> --help` (or -h). Handled BEFORE
  // the switch so each case body doesn't need its own help check. Nested
  // subcommands (hooks / team / config / peer / notes) are checked at both layers — e.g.
  // `ib team add --help` resolves to the "team add" entry, while `ib team
  // --help` resolves to the "team" entry.
  // `ib notes set <repo> <text...>` takes free text, so only the verb and repo
  // positions ask for help; a -h or --help after the repo is part of the notes.
  // `ib move` takes operands after `--` (a machine named -h is an operand there).
  const wantsHelp = command === "notes"
    ? args.slice(1, 3).some((a) => a === "--help" || a === "-h")
    : command === "move" && args.includes("--")
      ? hasHelpFlag(args.slice(0, args.indexOf("--")))
      : hasHelpFlag(args);
  // The send parser checks --attach operands before returning its help text.
  if (command && command !== "send" && wantsHelp) {
    // Try the deepest match first: "<command> <sub>" if a sub is present.
    // Only do this for the known sub-grouped commands; everywhere else, the
    // top-level command key is the only valid lookup.
    const sub = args[1];
    if (sub && (command === "hooks" || command === "team" || command === "config" || command === "peer" || command === "notes" || command === "usage")) {
      const subKey = `${command} ${sub}`;
      if (COMMAND_HELP[subKey]) {
        console.log(COMMAND_HELP[subKey]);
        return;
      }
    }
    // Alias normalisation — look up help text under the canonical command name.
    const canonical =
      command === "ls" ? "list"
      : command === "tree" ? "agents"
      : command === "q" ? "questions"
      : command === "new" ? "new-agent"
      : command === "restart" ? "respawn"
      : command === "init-agent-types" ? "init-types"
      : command === "list-agent-types" ? "list-types"
      : command === "show-agent-type" ? "show-type"
      : command === "models" ? "list-models"
      : command === "repos" ? "list-repos"
      : command;
    if (printCommandHelp(canonical)) return;
    // Unknown command + --help — fall through to top-level usage.
    printUsage();
    return;
  }

  if (command === "merge" || command === "retire" || command === "rehire" || command === "resume") {
    const merge = command === "merge" ? parseMergeArgs(args.slice(1)) : undefined;
    const address = merge?.agentId ?? args[1];
    if (address?.includes("/") && !address.startsWith("@")) {
      const { routeQualifiedLifecycle } = await import("./peers/cli-lifecycle");
      const result = await routeQualifiedLifecycle(address, {
        action: command, force: args.includes("--force"), ...(merge && { keep: merge.keep }),
      });
      if (result) {
        const unknown = merge?.unknown ?? args.slice(2).filter(arg => arg !== "--force");
        if (unknown.length) console.error(`Warning: unknown arguments ignored: ${unknown.join(" ")}`);
        await printAndExit(result);
      }
    }
  }

  switch (command) {
    case "add": {
      // `ib add [path] [name]` takes no flags. A name like `--name` would pass
      // isValidRepoName (a leading "-" is allowed) and register the flag itself
      // as the name, a path like `--name` would register a nonexistent
      // <cwd>/--name, and a third argument would be dropped, so all are refused.
      const name = args[2];
      if (args.length > 3 || args[1]?.startsWith("-") || name?.startsWith("-")) {
        console.error(COMMAND_HELP.add);
        process.exit(1);
      }
      const target = args[1] ?? process.cwd();
      // An optional name: needed when the folder's name is already registered.
      const result = await addRepo(target, name);
      console.log(result.message);
      process.exit(result.ok ? 0 : 1);
      break;
    }
    case "clone": {
      const [, url, subfolder] = args;
      if (!url || args.length > 3 || args.slice(1).some(arg => arg.startsWith("-"))) {
        console.error(COMMAND_HELP.clone);
        process.exit(1);
      }
      const { cloneRepoFromUrl } = await import("./clone-repo");
      const result = await cloneRepoFromUrl(url, subfolder);
      if (!result.ok) {
        console.error(result.message);
        process.exit(1);
      }
      console.log(result.message);
      break;
    }
    case "remove": {
      const target = args[1];
      if (!target) {
        console.error("Usage: ib remove <path|name>");
        process.exit(1);
      }
      const result = await removeRepo(target);
      console.log(result.message);
      process.exit(result.ok ? 0 : 1);
      break;
    }
    case "list-repos":
    case "repos": {
      // The registry only: unlike `ib list`, no agent directory is read.
      const json = args.includes("--json");
      const markdown = args.includes("--md");
      if (json && markdown) {
        console.error(COMMAND_HELP["list-repos"]);
        process.exit(1);
      }
      const repos = await listRepos();
      if (json) {
        const rows = repos.map((r) => ({ name: r.name, nickname: r.nickname ?? null, path: r.path, notes: r.notes ?? null }));
        console.log(JSON.stringify(rows, null, 2));
        break;
      }
      if (repos.length === 0) {
        console.log("No repos registered. Use 'ib add <path>' to add one.");
        break;
      }
      // Notes come from `ib notes` or the ib watch notes editor and can span several lines.
      const noteLines = (r: RepoEntry): string[] => {
        const notes = (r.notes ?? "").trimEnd();
        return notes ? notes.split(/\r?\n/) : [];
      };
      if (markdown) {
        // A "|" in a cell would end it early, and a cell cannot hold a newline.
        const cell = (s: string) => s.replaceAll("|", "\\|");
        console.log("| Name | Path | Notes |\n| --- | --- | --- |");
        for (const repo of repos) {
          console.log(`| ${cell(repoDisplayName(repo))} | ${cell(repo.path)} | ${cell(noteLines(repo).join("<br>"))} |`);
        }
        break;
      }
      const width = Math.max(...repos.map((r) => repoDisplayName(r).length));
      const indent = " ".repeat(width + 2);
      for (const repo of repos) {
        console.log(`${repoDisplayName(repo).padEnd(width)}  ${repo.path}`);
        for (const line of noteLines(repo)) console.log(`${indent}${line}`.trimEnd());
      }
      break;
    }
    case "push": {
      const repoId = args[1];
      if (!repoId) {
        console.error("Usage: ib push <repo-id>");
        process.exit(1);
      }
      const repos = await listRepos();
      const resolved = resolveRepo(repoId, repos);
      if (!resolved.ok) {
        console.error(repoResolutionError(repoId, resolved));
        process.exit(1);
      }
      const { pushRepo } = await import("./ib-commands");
      await printAndExit(await pushRepo(resolved.repo.path));
      break;
    }
    case "pull": {
      const interactive = args.includes("--interactive");
      const repoId = args.slice(1).find((a) => a !== "--interactive");
      if (!repoId) {
        console.error("Usage: ib pull <repo-id> [--interactive]");
        process.exit(1);
      }
      const repos = await listRepos();
      const resolved = resolveRepo(repoId, repos);
      if (!resolved.ok) {
        console.error(repoResolutionError(repoId, resolved));
        process.exit(1);
      }
      const { pullRepo } = await import("./ib-commands");
      await printAndExit(await pullRepo(resolved.repo.path, interactive));
      break;
    }
    case "notes": {
      // Explicit verbs, so a repo named "set" is never read as one. The
      // PreToolUse hook lets any agent run `show` but only coordinators run
      // `set` and `clear` (checkIbCommandAccess); a human at the CLI is not gated.
      const sub = args[1];
      const subUsage = sub ? COMMAND_HELP[`notes ${sub}`] : undefined;
      if (!subUsage) {
        if (sub) console.error(`Error: unknown notes subcommand '${sub}'`);
        console.error(COMMAND_HELP.notes);
        process.exit(1);
      }
      const repoKey = args[2];
      // Only `set` takes more arguments: the notes text.
      if (!repoKey || (sub !== "set" && args.length > 3)) {
        console.error(subUsage);
        process.exit(1);
      }
      const resolved = resolveRepo(repoKey, await listRepos());
      if (!resolved.ok) {
        console.error(repoResolutionError(repoKey, resolved));
        process.exit(1);
      }
      const repo = resolved.repo;
      if (sub === "show") {
        if (repo.notes) console.log(repo.notes);
        else console.error(`No notes for ${repo.name}`);
        break;
      }
      let notes: string | null = null;
      if (sub === "set") {
        notes = args.slice(3).join(" ") || await readStdinIfPiped();
        if (!notes.trim()) {
          console.error("Error: no notes given, as text or on stdin. To remove the notes, use `ib notes clear <repo>`.");
          console.error(subUsage);
          process.exit(1);
        }
      }
      const result = await setRepoNotes(repo.path, notes).catch((err: unknown) => ({
        ok: false,
        message: `Error: could not save the notes for ${repo.name}: ${err instanceof Error ? err.message : String(err)}`,
      }));
      if (result.ok) console.log(result.message);
      else console.error(result.message);
      process.exit(result.ok ? 0 : 1);
      break;
    }
    case "list":
    case "ls": {
      const managerIdx = args.indexOf("--manager");
      const manager = managerIdx === -1 ? undefined : args[managerIdx + 1];
      if (managerIdx !== -1 && !manager) {
        console.error("Usage: ib <command> <agent-id>");
        process.exit(1);
      }
      const options: ListOptions = {
        manager,
        repo: parseRepoFilter(args),
        json: args.includes("--json"),
        verbose: args.includes("--verbose") || args.includes("-v"),
        noPeers: args.includes("--no-peers") || undefined,
        status: await parseStatusFilter(args),
        showEmpty: args.includes("--show-empty") || undefined,
      };
      const { routeListThroughWatchdog } = await import("./list-broker");
      const result = await routeListThroughWatchdog(options) ?? await listAgents(options, process.cwd());
      if (result.stderr) console.error(result.stderr);
      if (result.stdout) console.log(result.stdout);
      if (result.exitCode !== 0) process.exit(result.exitCode);
      break;
    }
    case "usage": {
      if (!args[1]) {
        printCommandHelp("usage");
        break;
      }
      if (args[1] === "web") {
        try {
          const { runUsageWeb } = await import("./usage-web-command");
          runUsageWeb(args.slice(2));
        } catch (err) {
          console.error(`Usage dashboard failed: ${err instanceof Error ? err.message : String(err)}`);
          process.exit(1);
        }
        break;
      }
      if (args[1] === "sync") {
        try {
          const { runUsageSync } = await import("./usage-sync-command");
          const code = await runUsageSync(args.slice(2));
          if (code !== 0) process.exitCode = code;
        } catch (err) {
          console.error(`Usage sync failed: ${err instanceof Error ? err.message : String(err)}`);
          process.exitCode = 1;
        }
        break;
      }
      if (args[1] !== "scan" && args[1] !== "scan-worker") {
        console.error(`Unknown usage subcommand ${args[1]}`);
        process.exitCode = 1;
        break;
      }
      try {
        if (args[1] === "scan-worker") {
          const { runUsageScanWorker } = await import("./usage/remote-scan");
          await runUsageScanWorker(args.slice(2));
        } else {
          const { runUsageScan } = await import("./usage-command");
          const code = await runUsageScan(args.slice(2));
          if (code !== 0) process.exitCode = code;
        }
      } catch (err) {
        console.error(`Usage scan failed: ${err instanceof Error ? err.message : String(err)}`);
        process.exitCode = 1;
      }
      break;
    }
    case "check": {
      const { runCheck } = await import("./check-command");
      const result = await runCheck(args.slice(1));
      if (result.stdout) console.log(result.stdout);
      if (result.stderr) console.error(result.stderr);
      process.exitCode = result.exitCode;
      break;
    }
    case "state": {
      const managerIdx = args.indexOf("--manager");
      const managerAddress = managerIdx < 0 ? undefined : args[managerIdx + 1];
      if (managerIdx >= 0 && !managerAddress) {
        console.error("Usage: ib <command> <agent-id>");
        process.exit(1);
      }
      const json = args.includes("--json");
      const verbose = args.includes("--verbose") || args.includes("-v");
      const cleanup = args.includes("--cleanup");
      const dryRun = args.includes("--dry-run");
      if (systemCodexPolicy && cleanup) throw new Error("Only the user can run ib state --cleanup.");
      if (dryRun && !cleanup) {
        console.error("Error: --dry-run only makes sense with --cleanup");
        process.exit(1);
      }
      if (!cleanup) {
        const { routeReadThroughWatchdog } = await import("./read-broker");
        const routed = await routeReadThroughWatchdog({ op: "state", json, verbose, manager: managerAddress });
        if (routed) await printAndExit(routed);
      }

      const { readAllAgents, detectAgentStates } = await import("./agents");
      const { formatStateView, gatherStateRows, gatherOrphans, buildTrackedSets, prepareAndRunCleanup } = await import("./state-command");
      const repos = await listRepos();
      const manager = managerAddress ? await requireAgent(managerAddress, repos) : null;
      if (!repos.length) {
        console.log("No repos registered. Use 'ib add <path>' to add one.");
        break;
      }
      const inputs = repos.map(r => ({ path: r.path, name: repoDisplayName(r) }));
      // Archived records contribute to the tracked set, so their historical
      // sessions and PIDs are never misidentified as orphans.
      const { agents, errors, liveTmuxSessions } = await readAllAgents(inputs, true);
      if (verbose) for (const { error } of errors) console.error(`Warning: ${error}`);
      await detectAgentStates(agents, { reap: false });
      const gathered = await gatherStateRows(repos, agents, manager);
      const repoPaths = repos.map(r => r.path);
      const tracked = await buildTrackedSets(agents);
      const orphans = await gatherOrphans(tracked, liveTmuxSessions, repoPaths);
      const cleanupResult = cleanup
        ? await prepareAndRunCleanup(orphans, () => readAllAgents(inputs, true), { dryRun, repoPaths })
        : null;
      console.log(formatStateView(gathered, orphans, json,
        cleanupResult ? { report: cleanupResult.cleanupReport, dryRun } : undefined));
      break;
    }
    case "watchdog": {
      const launchId = args[3];
      if (!args[1] || (args.length > 2 && (args.length !== 4 || args[2] !== "--launch-id" || !launchId))) {
        console.error("Usage: ib watchdog <id> [--launch-id <id>]");
        process.exit(1);
      }
      const { runManagedPerAgentWatchdog } = await import("./watchdog");
      const agent = await requireAgent(args[1], await listRepos());
      await runManagedPerAgentWatchdog(agent.id, agent.repoPath, getIbBuildIdentity(), launchId);
      break;
    }
    case "generate-summary": {
      const agentDir = args[1];
      if (!agentDir) {
        console.error("Usage: ib generate-summary <agentDir>");
        process.exit(1);
      }
      const { generateSummary } = await import("./generate-summary");
      try {
        await generateSummary(agentDir);
      } catch { /* ignore — fire-and-forget subprocess */ }
      break;
    }
    case "sandbox-log-stream": {
      const predicate = args[args.indexOf("--predicate") + 1];
      if (!args.includes("--predicate") || !predicate || predicate.length > 4096) {
        console.error(COMMAND_HELP["sandbox-log-stream"]);
        process.exitCode = 1;
        return;
      }
      const { runSandboxLogStream, sandboxLogStreamArgv } = await import("./sandbox-log-stream");
      process.exitCode = await runSandboxLogStream(sandboxLogStreamArgv(predicate));
      return;
    }
    case "sandbox-collector": {
      const collector = await import("./sandbox-collector");
      const action = args[1];
      if (action === "serve") {
        // --lock-fd: the daemon.lock fd an attach won and handed over (fd 3).
        const lockFdText = args.includes("--lock-fd") ? args[args.indexOf("--lock-fd") + 1] : undefined;
        if (lockFdText !== undefined && !/^[3-9]$/.test(lockFdText)) {
          console.error(COMMAND_HELP["sandbox-collector"]);
          process.exitCode = 1;
          return;
        }
        process.exitCode = await collector.serveSandboxCollector({ lockFd: lockFdText === undefined ? undefined : Number(lockFdText) });
        return;
      }
      if (action === "status") {
        console.log(collector.sandboxCollectorStatus());
        return;
      }
      if (action === "stop") {
        console.log(collector.stopSandboxCollector()
          ? "Stop requested: every running launch stops collecting until its agent is resumed."
          : "The shared collector is not running.");
        return;
      }
      if (action === "restart") {
        console.log(collector.restartSandboxCollector()
          ? "Restart requested: running launches start a new collector, which re-adopts them."
          : "The shared collector is not running.");
        return;
      }
      const dir = args[args.indexOf("--dir") + 1];
      const ownerText = args[args.indexOf("--owner") + 1];
      const agentLog = args[args.indexOf("--agent-log") + 1];
      if (action !== "attach" || !args.includes("--dir") || !args.includes("--owner") || !args.includes("--agent-log") ||
          !dir?.startsWith("/") || !/\/sandbox-log\.[a-zA-Z0-9]+$/.test(dir) ||
          !agentLog?.startsWith("/") || !ownerText || !/^[1-9]\d{0,9}$/.test(ownerText) || Number(ownerText) > 2147483647) {
        console.error(COMMAND_HELP["sandbox-collector"]);
        process.exitCode = 1;
        return;
      }
      process.exitCode = await collector.attachSandboxLaunch({ dir, owner: Number(ownerText), agentLog });
      return;
    }
    case "sandbox-proxy":
    case "sandbox-proxy-launch":
    case "sandbox-proxy-stop": {
      const option = (name: string): string | undefined => {
        const index = args.indexOf(name);
        return index >= 0 ? args[index + 1] : undefined;
      };
      const portText = option("--port");
      const domainsFile = option("--domains");
      const logFile = option("--log");
      const agentLogFile = option("--agent-log");
      const pidFile = option("--pid-file");
      const readyFile = option("--ready-file");
      const pid = option("--pid");
      if (!portText || !domainsFile || !logFile || !agentLogFile || !pidFile || !readyFile ||
          !/^[1-9][0-9]*$/.test(portText)) {
        console.error(COMMAND_HELP[command]);
        process.exit(1);
      }
      const port = Number(portText);
      if (port > 65535 || !isValidShellPath(domainsFile) || !isValidShellPath(logFile) ||
          !isValidShellPath(agentLogFile) || !isValidShellPath(pidFile) || !isValidShellPath(readyFile)) {
        console.error("Invalid sandbox proxy port or file path");
        process.exit(1);
      }
      const proxy = await import("./sandbox-proxy");
      if (command === "sandbox-proxy-stop") {
        const stopped = pid && /^[1-9][0-9]*$/.test(pid) &&
          await proxy.stopSandboxProxyProcess(Number(pid), { port, domainsFile, logFile, agentLogFile, pidFile, readyFile });
        if (!stopped) process.exitCode = 1;
      } else if (command === "sandbox-proxy") {
        try {
          await proxy.runSandboxProxy({ port, domainsFile, logFile, agentLogFile, pidFile, readyFile });
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
          process.exit(1);
        }
      } else {
        try {
          const pid = await proxy.launchSandboxProxyDetached({
            port,
            domainsFile,
            logFile,
            agentLogFile,
            pidFile,
            readyFile,
          });
          console.log(pid);
        } catch (err) {
          console.error(err instanceof Error ? err.message : String(err));
          process.exit(1);
        }
      }
      break;
    }
    case "write-proxy-pid": {
      const agentId = args[1];
      const pidArg = args[2];
      const portArg = args[3];
      if (!agentId || !pidArg || !portArg || !isValidPeerSenderIdSegment(agentId) ||
          !/^[1-9][0-9]*$/.test(pidArg) || !/^[1-9][0-9]*$/.test(portArg) || Number(portArg) > 65535) {
        console.error("Usage: ib write-proxy-pid <agent-id> <pid> <port>");
        process.exit(1);
      }
      const { mutateAgentMeta } = await import("./agents");
      const repos = await listRepos();
      const agentDir = await resolveLauncherAgentDir(agentId, process.cwd(), repos);
      if (!agentDir) {
        console.error(`Agent ${agentId} is not registered for launcher cwd ${process.cwd()}.`);
        process.exit(1);
      }
      const { bindRepoCodexLauncherMeta, mutateRepoCodexLaunchMeta } = await import("./repo-codex-startup");
      const repoLaunch = process.env[runtimeNames.REPO_CODEX_LAUNCH_ID_ENV] !== undefined;
      const writeMeta = repoLaunch ? mutateRepoCodexLaunchMeta : mutateAgentMeta;
      const wrote = await writeMeta(agentDir, (meta) => {
        if (!bindRepoCodexLauncherMeta(meta)) return null;
        meta.sandbox_proxy_pid = Number(pidArg);
        meta.sandbox_proxy_port = Number(portArg);
      });
      if (!wrote && repoLaunch) process.exit(1);
      break;
    }
    case "write-pid": {
      // Internal subcommand called by start.sh to record the
      // spawned process PID. Routes through mutateAgentMeta so the
      // claude_pid write does not race with concurrent meta.json mutations
      // from the codex SessionStart hook (which writes codex_session_id) or
      // the watchdog (which writes watchdog_pid). The naive inline
      // `bun -e readFileSync...writeFileSync` it replaces had a real
      // lost-write race window on codex agents.
      // Usage: ib write-pid <agent-id> <pid>
      const wpAgentId = args[1];
      const wpPidArg = args[2];
      if (!wpAgentId || !wpPidArg) {
        console.error("Usage: ib write-pid <agent-id> <pid>");
        process.exit(1);
      }
      if (!isValidPeerSenderIdSegment(wpAgentId)) {
        console.error(`Invalid agent ID: ${wpAgentId}`);
        process.exit(1);
      }
      // Validate PID syntactically — start.sh passes $! which is always
      // numeric, but defense-in-depth rejects anything that isn't a
      // positive integer to keep garbage out of meta.json.
      if (!/^[1-9][0-9]*$/.test(wpPidArg)) {
        console.error(`Invalid PID: ${wpPidArg}`);
        process.exit(1);
      }
      const { mutateAgentMeta } = await import("./agents");
      const wpRepos = await listRepos();
      const wpAgentDir = await resolveLauncherAgentDir(wpAgentId, process.cwd(), wpRepos);
      if (!wpAgentDir) {
        console.error(`Agent ${wpAgentId} is not registered for launcher cwd ${process.cwd()}.`);
        process.exit(1);
      }
      const wpPidEpoch = Math.floor(Date.now() / 1000);
      const { bindRepoCodexLauncherMeta, mutateRepoCodexLaunchMeta } = await import("./repo-codex-startup");
      const repoLaunch = process.env[runtimeNames.REPO_CODEX_LAUNCH_ID_ENV] !== undefined;
      const writeMeta = repoLaunch ? mutateRepoCodexLaunchMeta : mutateAgentMeta;
      const wrote = await writeMeta(wpAgentDir, (meta) => {
        if (!bindRepoCodexLauncherMeta(meta)) return null;
        if (meta.repo_codex_startup && meta.claude_pid && meta.claude_pid !== wpPidArg) return null;
        meta.claude_pid = wpPidArg;
        meta.claude_pid_epoch = wpPidEpoch;
      });
      if (!wrote && repoLaunch) {
        console.error(`Agent ${wpAgentId} could not register the PID for this repo Codex launch.`);
        process.exit(1);
      }
      break;
    }
    case "watch": {
      if (!Bun.which("tmux")) {
        console.error("Error: 'tmux' not found on PATH. Install tmux: brew install tmux");
        process.exit(1);
      }
      const { launchDashboard } = await import("./tui/dashboard");
      await launchDashboard();
      break;
    }
    case "bounce": {
      const { bounceWatch } = await import("./coordinator");
      await printAndExit(await bounceWatch());
      break;
    }
    case "agents":
    case "tree": {
      const verbose = args.includes("--verbose") || args.includes("-v");
      const noPeers = args.includes("--no-peers") || undefined;
      const repoKey = parseRepoFilter(args);
      const width = process.stdout.columns || 120;
      const { routeReadThroughWatchdog } = await import("./read-broker");
      const routed = await routeReadThroughWatchdog({ op: "tree", verbose, noPeers, repo: repoKey, width: Math.min(1000, width) });
      if (routed) await printAndExit(routed);

      const { readAllAgents, detectAgentStates } = await import("./agents");
      const { formatAgentTree } = await import("./read-command-format");
      const { readPeerAgentGroups, selectListedRepo } = await import("./peer-listing");
      let repos = await listRepos();
      let peers: PeerAgentGroup[];
      let selectedRepo: string | undefined;
      if (repoKey === undefined) {
        peers = await readPeerAgentGroups(noPeers);
      } else {
        const selection = await selectListedRepo(repoKey, resolveRepo(repoKey, repos), noPeers);
        if (selection.error !== undefined) {
          console.error(selection.error);
          process.exit(1);
        }
        ({ name: selectedRepo, repos, peers } = selection);
      }
      if (!repos.length) {
        console.log(formatAgentTree([], repos, width, undefined, peers, selectedRepo));
        break;
      }
      const { agents, errors } = await readAllAgents(repos.map(r => ({ path: r.path, name: repoDisplayName(r) })), false);
      if (verbose) for (const { error } of errors) console.error(`Warning: ${error}`);
      await detectAgentStates(agents, { reap: false });
      // The system coordinator belongs to no repo.
      const { readSystemCoordinatorListing } = await import("./coordinator");
      const coordinator = repoKey === undefined ? await readSystemCoordinatorListing() : undefined;
      console.log(formatAgentTree(agents, repos, width, coordinator, peers, selectedRepo));
      break;
    }
    case "look": {
      const target = args[1];
      if (!target) {
        console.error("Usage: ib <command> <agent-id>");
        process.exit(1);
      }
      const hasAll = args.includes("--all");
      const hasFollow = args.includes("--follow");
      const linesIdx = args.indexOf("--lines");
      const linesToken = linesIdx < 0 ? "100" : args[linesIdx + 1] ?? "";
      const lines = hasAll ? 10_000 : Number(linesToken);
      if (!hasAll && (!/^\d+$/.test(linesToken) || !Number.isSafeInteger(lines) || lines < 1)) {
        console.error("Error: --lines requires a positive integer");
        process.exit(1);
      }

      const { routeLookThroughWatchdog } = await import("./look-broker");
      const routed = await routeLookThroughWatchdog({ target, lines, follow: hasFollow });
      if (routed) {
        if (routed.stderr) console.error(routed.stderr);
        if (routed.stdout) process.stdout.write(routed.stdout);
        if (routed.exitCode !== 0) process.exit(routed.exitCode);
        break;
      }

      const agent = await requireAgent(target, await listRepos());
      const tmuxSession = agent.meta.tmux_session;

      if (hasFollow) {
        if (!tmuxSession) {
          console.error("Agent has no tmux session");
          process.exit(1);
        }
        console.error(`Attaching to ${agent.id} (Ctrl+b d to detach)...`);
        const attachProc = Bun.spawn(["tmux", "attach", "-t", tmuxSessionTarget(tmuxSession), "-r"], {
          stdin: "inherit",
          stdout: "inherit",
          stderr: "inherit",
        });
        process.exit(await attachProc.exited);
        break;
      }

      const { captureTmuxOutput } = await import("./tmux-poller");

      if (tmuxSession) {
        const output = await captureTmuxOutput(tmuxSession, lines);
        if (output !== null) {
          process.stdout.write(output);
          break;
        }
      }

      // No tmux session or session not found — fall back to agent.log
      const { readAgentLog } = await import("./agents");
      const logLines = await readAgentLog(agent);
      console.log(logLines.join("\n"));
      break;
    }
    case "info": {
      const target = args[1];
      if (target) {
        const { routeReadThroughWatchdog } = await import("./read-broker");
        const routed = await routeReadThroughWatchdog({ op: "info", target });
        if (routed) await printAndExit(routed);
      }
      const { detectAgentStates } = await import("./agents");
      const { formatAgentInfo } = await import("./read-command-format");
      const agent = await requireAgent(target, await listRepos());
      await detectAgentStates([agent], { reap: false });
      console.log(formatAgentInfo(agent));
      break;
    }
    case "questions":
    case "q": {
      const all = args.includes("--all") || args.includes("-a");
      const { routeReadThroughWatchdog } = await import("./read-broker");
      const routed = await routeReadThroughWatchdog({ op: "questions", all });
      if (routed) await printAndExit(routed);
      const { readPendingQuestions, readAllQuestions } = await import("./agents");
      const { formatQuestions } = await import("./read-command-format");
      const read = all ? readAllQuestions : readPendingQuestions;
      console.log(await formatQuestions(await listRepos(), all, repo => read(repo.path)));
      break;
    }
    case "diff": {
      const statOnly = args.includes("--stat");
      const diffArgs = args.slice(1).filter((a) => a !== "--stat");
      const explicit = diffArgs[0];
      const diffAgentId = explicit ?? process.cwd().match(runtimeNames.AGENT_CWD_PATTERN)?.[1];
      if (diffAgentId) {
        const { routeReadThroughWatchdog } = await import("./read-broker");
        const routed = await routeReadThroughWatchdog({ op: "diff", target: explicit, stat: statOnly });
        if (routed) await printAndExit(routed);
      }

      if (diffAgentId) {
        const agent = await requireAgent(diffAgentId, await listRepos());
        const { diffAgent } = await import("./ib-commands");
        await printAndExit(await diffAgent(agent, { stat: statOnly }));
      } else {
        // No agent context — diff current branch vs its merge-base
        const { diffCwd } = await import("./ib-commands");
        await printAndExit(await diffCwd({ stat: statOnly }));
      }
      break;
    }
    case "status": {
      const explicit = args[1];
      const statusAgentId = explicit ?? process.cwd().match(runtimeNames.AGENT_CWD_PATTERN)?.[1];
      if (statusAgentId) {
        const { routeReadThroughWatchdog } = await import("./read-broker");
        const routed = await routeReadThroughWatchdog({ op: "status", target: explicit });
        if (routed) await printAndExit(routed);
      }

      const agent = await requireAgent(statusAgentId, await listRepos());
      const { statusAgent } = await import("./ib-commands");
      await printAndExit(await statusAgent(agent));
      break;
    }
    case "send": {
      collectSendCleanupDiagnostics();
      // Parse known flags (--attach, --from, -f/--file) at any position. Unknown short
      // flags (e.g. `-x`) and unknown long flags (e.g. `--bogus`) are rejected
      // BEFORE the target is seen so typos surface immediately. A machine
      // name in a qualified target can start with `-`. AFTER the target,
      // raw tokens — including ones that start with `-` — are joined
      // as the message body, so users can send messages like "-n hello".
      const sendArgs = args.slice(1);
      // Check the raw tokens before --from or -f can consume an incomplete
      // --attach as its own operand, even when help was requested.
      const sendOptions = ["--attach", "--from", "-f", "--file", "-h", "--help"];
      if (sendArgs.some((token, i) => token === "--attach" && (!sendArgs[i + 1] || sendOptions.includes(sendArgs[i + 1]!)))) {
        console.error("Error: --attach requires a path");
        process.exit(1);
      }
      if (wantsHelp) {
        printCommandHelp("send");
        return;
      }

      let fromAgent: string | undefined;
      let filePath: string | undefined;
      const attachments: string[] = [];
      const filteredSendArgs: string[] = [];
      let seenTarget = false;
      for (let i = 0; i < sendArgs.length; i++) {
        const tok = sendArgs[i]!;
        // Known flags are always recognized, before OR after the target.
        // Existing scripts pass `ib send <id> -f <path>` and that must keep
        // working.
        if (tok === "--from") {
          if (!sendArgs[i + 1]) { console.error("Error: --from requires a value"); process.exit(1); }
          fromAgent = sendArgs[++i];
          continue;
        }
        if (tok === "--attach") {
          attachments.push(sendArgs[++i]!);
          continue;
        }
        if (tok === "-f" || tok === "--file") {
          if (!sendArgs[i + 1]) { console.error(`Error: ${tok} requires a path`); process.exit(1); }
          filePath = sendArgs[++i];
          continue;
        }
        if (!seenTarget) {
          if (tok.startsWith("-") && !/^[-a-z0-9_]+\/[^/]/i.test(tok)) {
            console.error(`Error: unknown flag '${tok}'`);
            process.exit(1);
          }
          // First non-flag positional is the target.
          filteredSendArgs.push(tok);
          seenTarget = true;
        } else {
          // After the target: tokens are message body, no flag parsing.
          filteredSendArgs.push(tok);
        }
      }

      const usage = "Usage: ib send [--from <id>] <target> [-f <path>] [--attach <file>]... [message...]\n  -f, --file <path>  Read message body from a file\n  --attach <file>    Copy a file for local or paired remote recipients (repeatable)";

      if (!filteredSendArgs[0]) {
        console.error(usage);
        console.error("Targets: @system, @coordinator, @<repo>, @<repo>/<agent-id>, @<team>, <agent-id>, <machine>/<agent>, <machine>/<repo>/<agent>, <machine>/@system, or <machine>/@<repo>");
        process.exit(1);
      }

      const target = filteredSendArgs[0]!;
      const inlineMessage = filteredSendArgs.slice(1).join(" ");

      // Mutex: -f and inline message are mutually exclusive.
      if (filePath && inlineMessage) {
        console.error("Error: cannot combine -f/--file with an inline message");
        process.exit(1);
      }
      if (systemCodexPolicy) {
        if (fromAgent !== undefined && fromAgent !== SYSTEM_AGENT_ID) {
          throw new Error("The system coordinator can only send as @system. Omit --from.");
        }
        for (const path of filePath ? [filePath, ...attachments] : attachments) {
          await systemCodexPolicy.assertSystemCodexFileOperand(path);
        }
      }

      const controller = new AbortController();
      const interruptedInput = Promise.withResolvers<void>();
      const interrupt = () => { controller.abort(); interruptedInput.resolve(); };
      process.on("SIGINT", interrupt);
      let staged: Awaited<ReturnType<typeof import("./peers/local-attachments").stageLocalAttachments>> | undefined;
      let retain = false;
      let result: Awaited<ReturnType<typeof cliActions.sendMessage>>;
      try {
        const prepare = async () => {
          const repos = await listRepos();
          let fileContent: string | undefined;
          if (filePath) {
            const file = Bun.file(filePath);
            if (!await file.exists()) throw new Error(`Error: file not found: ${filePath}`);
            try { fileContent = (await file.text()).trim(); }
            catch (err) { throw new Error(`Error: could not read file ${filePath}: ${err instanceof Error ? err.message : String(err)}`); }
          }
          return { repos, fileContent };
        };
        const input = await Promise.race([prepare(), interruptedInput.promise.then((): never => { throw controller.signal.reason; })]);
        controller.signal.throwIfAborted();
        const repos = input.repos;
        const readBody = messageBodyReader(inlineMessage, input.fileContent);
        let sender: ReturnType<typeof import("./peers/local-attachments").resolveAttachmentSender> | undefined;
        const attachmentSender = attachments.length ? () =>
          sender ??= import("./peers/local-attachments").then(module => module.resolveAttachmentSender()) : undefined;
        const readRawMessage = async () => {
          const body = await Promise.race([readBody(), interruptedInput.promise.then(() => "")]);
          controller.signal.throwIfAborted();
          return body;
        };
        const readMessage = async () => {
          if (staged) return staged.message;
          const body = await readRawMessage();
          if (!attachmentSender) return body;
          const { stageLocalAttachments } = await import("./peers/local-attachments");
          staged = await stageLocalAttachments(body, attachments, await attachmentSender(), controller.signal);
          return staged.message;
        };
        const { routeCliSend } = await import("./send-broker");
        const route = await routeCliSend({ target, fromAgent, readMessage, usage, repos, attachmentSender, attachments, readRawMessage }, {
          signal: controller.signal, onUncertain: () => { retain = true; },
        });
        if ("result" in route) {
          result = route.result;
        } else {
          const { agent, isSystemCoordinator, team } = route.local;
          if (!agent && !isSystemCoordinator && !team) throw new Error(`Agent not found: ${target}`);
          const message = await readMessage();
          controller.signal.throwIfAborted();
          if (!message) throw new Error(usage);
          const opts = { fromAgent: route.fromAgent, ...(attachmentSender && { noPassthrough: true }) };
          if (isSystemCoordinator) result = await cliActions.sendToSystemCoordinator(message, opts);
          else if (team) result = await cliActions.teamSend(team.name, team.members, message, opts, repos);
          else result = await cliActions.sendMessage(agent!, message, opts);
        }
        retain ||= result.ok;
      } catch (err) {
        const { brokerFail, interruptedSend } = await import("./spawn-broker");
        result = controller.signal.aborted ? interruptedSend("unpublished") : brokerFail(err instanceof Error ? err.message : String(err));
      } finally {
        process.off("SIGINT", interrupt);
        if (!retain) await staged?.cleanup();
      }
      await printAndExit(result);
      break;
    }
    case "nickname": {
      // One optional operand: none shows the nickname, `--clear` or "" clears
      // it (as an empty `N` submission in ib watch does), anything else sets
      // it. A second operand is refused rather than dropped, so an unquoted
      // `ib nickname <id> my agent` cannot set "my". `--clear` with no id is
      // a missing id, not an agent named "--clear".
      const target = args[1];
      const rest = args.slice(2);
      if (!target || target === "--clear" || rest.length > 1) {
        console.error(COMMAND_HELP.nickname);
        process.exit(1);
      }
      const value = rest[0];
      if (value === undefined) {
        const { routeReadThroughWatchdog } = await import("./read-broker");
        const brokered = await routeReadThroughWatchdog({ op: "nickname", target });
        if (brokered) await printAndExit(brokered);
      }
      const agent = await requireAgent(target, await listRepos());
      if (value === undefined) {
        console.log(agent.meta.nickname ?? "(no nickname set)");
        process.exit(0);
      }
      const { renameAgent } = await import("./ib-commands");
      // null clears: renameAgent deletes the field, never writes "".
      await printAndExit(await renameAgent(agent, value === "--clear" || value === "" ? null : value));
      break;
    }
    case "retire": {
      const target = args[1];
      if (!target) { console.error("Usage: ib <command> <agent-id>"); process.exit(1); }
      const extraArgs = args.slice(2).filter((a) => a !== "--force");
      if (extraArgs.length > 0) {
        console.error(`Warning: unknown arguments ignored: ${extraArgs.join(" ")}`);
      }
      // A sandboxed WORKTREE agent cannot retire an agent itself (it cannot read
      // the main repo root or write the archive), so it asks its own —
      // unsandboxed — watchdog to do it. Null for every other caller, which
      // retires directly as before. See routeLifecycleThroughWatchdog.
      {
        const { routeLifecycleThroughWatchdog } = await import("./lifecycle-broker");
        const brokered = await routeLifecycleThroughWatchdog({ op: "retire", target, resolveAddress: true });
        if (brokered) await printAndExit(brokered);
      }
      const agent = await requireAgent(target, await listRepos());
      await printAndExit(await cliActions.retireAgent(agent));
      break;
    }
    case "rehire": {
      const agentId = args[1];
      if (!agentId) {
        console.error("Usage: ib rehire <agent-id>");
        process.exit(1);
      }
      if (args.length > 2) {
        console.error(`Warning: unknown arguments ignored: ${args.slice(2).join(" ")}`);
      }
      // A sandboxed WORKTREE agent cannot rehire an agent itself (it cannot
      // read the archive or the main repo root, or start the session), so its
      // own — unsandboxed — watchdog does it. Null for every other caller,
      // which rehires directly as before. See routeLifecycleThroughWatchdog.
      {
        const { routeLifecycleThroughWatchdog } = await import("./lifecycle-broker");
        const brokered = await routeLifecycleThroughWatchdog({ op: "rehire", target: agentId });
        if (brokered) await printAndExit(brokered);
      }
      const agent = await requireAgent(agentId, await listRepos(), "rehire");
      await printAndExit(await cliActions.rehireAgent(agent.id, { repoPath: agent.repoPath }));
      break;
    }
    case "nuke": {
      // User-only command: no agent may nuke. This is the defense-in-depth
      // backstop to the agent-path hook (which denies `ib nuke` for every
      // agent); it guards a caller that reached the CLI dispatch anyway (e.g. a
      // misconfigured hook), mirroring newAgent()'s caller gate. A human /
      // primary-Claude caller resolves to null and is unrestricted; a verified
      // agent caller is refused. An unverifiable caller is denied (fail-closed).
      const { resolveCallerAgentContext } = await import("./ib-commands");
      try {
        const nukeCaller = await resolveCallerAgentContext(process.cwd());
        const { localCliCaller } = await import("./peers/send-caller");
        const callerId = nukeCaller
          ? (typeof nukeCaller.meta.id === "string" ? nukeCaller.meta.id : "this agent")
          : await localCliCaller.isSystem() ? SYSTEM_AGENT_ID : undefined;
        if (callerId !== undefined) {
          console.error(`Error: '${callerId}' cannot run 'ib nuke' — nuke is a user-only command. Ask the user to nuke the agent, or use 'ib retire' to tear it down.`);
          process.exit(1);
        }
      } catch (err) {
        console.error(`Error: cannot verify caller for 'ib nuke': ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      }
      const repos = await listRepos();
      const agent = await requireAgent(args[1], repos);
      await printAndExit(await cliActions.nukeAgent(agent));
      break;
    }
    case "merge-check": {
      const target = args[1];
      if (target) {
        const { routeReadThroughWatchdog } = await import("./read-broker");
        const routed = await routeReadThroughWatchdog({ op: "merge-check", target });
        if (routed) await printAndExit(routed);
      }
      const agent = await requireAgent(target, await listRepos());
      const { mergeCheckAgent } = await import("./ib-commands");
      await printAndExit(await mergeCheckAgent(agent));
      break;
    }
    case "merge": {
      const parsedMerge = parseMergeArgs(args.slice(1));
      const target = parsedMerge.agentId;
      if (!target) { console.error("Usage: ib <command> <agent-id>"); process.exit(1); }
      if (parsedMerge.unknown.length > 0) {
        console.error(`Warning: unknown arguments ignored: ${parsedMerge.unknown.join(" ")}`);
      }
      // A sandboxed WORKTREE agent cannot merge an agent itself (every git call
      // on the main repo root fails, and the close cannot write the archive),
      // so its own — unsandboxed — watchdog does it and merges into this
      // agent's worktree. Null for every other caller, which merges directly
      // as before. See routeLifecycleThroughWatchdog.
      {
        const { routeLifecycleThroughWatchdog } = await import("./lifecycle-broker");
        const brokered = await routeLifecycleThroughWatchdog({ op: "merge", target, resolveAddress: true, keep: parsedMerge.keep });
        if (brokered) await printAndExit(brokered);
      }
      const agent = await requireAgent(target, await listRepos());
      const resolved = resolveMergeTargetDir(agent, process.cwd());
      if (!resolved.ok) {
        console.error(resolved.error);
        process.exit(1);
      }
      await printAndExit(await cliActions.mergeAgent(agent, resolved.targetDir, { keep: parsedMerge.keep }));
      break;
    }
    case "sandbox": {
      // `ib sandbox refresh <id> | --all` (A4 G2). Re-derives an agent's
      // sandbox + paths from the current type files and restarts it through the
      // ordinary resume path. `seal` is the internal helper below (A4 G3).
      const sub = args[1];
      const repos = await listRepos();
      const { detectAgentStates, readAllAgents } = await import("./agents");
      const { refreshAgentSandbox } = await import("./ib-commands");

      if (sub === "refresh") {
        const target = args[2];
        if (!target) {
          console.error("Usage: ib sandbox refresh <agent-id> | ib sandbox refresh --all");
          process.exit(1);
        }

        if (target === "--all") {
          // Resolve the current repo from cwd (same rule @coordinator uses):
          // exact match, prefix match, or an agent worktree's root repo.
          const ownRepo = findOwnRepo(process.cwd(), repos);
          if (!ownRepo) {
            console.error("Error: 'ib sandbox refresh --all' must run from within a registered repo");
            process.exit(1);
          }

          const { agents } = await readAllAgents(
            repos.map((r) => ({ path: r.path, name: repoDisplayName(r) })),
            false,
          );
          let repoAgents = agents.filter((a) => sameRepoPath(a.repoPath, ownRepo.path));
          // Live state so only non-stopped agents are touched.
          await detectAgentStates(repoAgents, { reap: false });
          repoAgents = repoAgents
            .filter((a) => a.state !== "stopped")
            .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

          if (repoAgents.length === 0) {
            console.log(`No non-stopped agents to refresh in ${repoDisplayName(ownRepo)}`);
            process.exit(0);
          }

          const { refreshAgentsSandbox } = await import("./ib-commands");
          const { lines, anyFailed } = await refreshAgentsSandbox(repoAgents);
          for (const line of lines) console.log(line);
          process.exit(anyFailed ? 1 : 0);
        }

        const agent = await requireAgent(target, repos);
        // Lifecycle path: about to mutate the agent (refresh restarts it).
        await detectAgentStates([agent], { reap: true });
        await printAndExit(await refreshAgentSandbox(agent));
      }

      if (sub === "seal" || sub === "delete-seal" || sub === "verify-seal") {
        // Internal (A4 G3): write/refresh ONE agent's sealed record. Invoked
        // unsandboxed — either directly, or through the tmux server for a
        // sandboxed spawner that cannot write the denied seal dir itself.
        // Recomputes the record from the read-only
        // agent-type files (canSpawnChildren resolution) + the agent's meta.
        const target = args[2];
        if (!target || !isValidAgentId(target)) {
          console.error(`Usage: ib sandbox ${sub} <agent-id> --repo-id <repo-id>`);
          process.exit(1);
        }
        const requestedRepoId = args[3] === "--repo-id" ? args[4] : undefined;
        if (!requestedRepoId || !/^[0-9a-f]{8}$/.test(requestedRepoId)) {
          console.error(`Usage: ib sandbox ${sub} <agent-id> --repo-id <repo-id>`);
          process.exit(1);
        }
        const { getRepoId } = await import("./ib-commands");
        const { applySealCapabilityAction } = await import("./agent-seal");
        const matchingRepos: RepoEntry[] = [];
        for (const repo of repos) {
          if (await getRepoId(repo.path) === requestedRepoId) matchingRepos.push(repo);
        }
        if (matchingRepos.length !== 1) {
          console.error(`Repository not found or ambiguous: ${requestedRepoId}`);
          process.exit(1);
        }
        const action = sub === "seal" ? "write" : sub === "verify-seal" ? "verify" : "delete";
        let meta: Record<string, unknown> | undefined;
        if (action === "write" || action === "verify") {
          const repo = matchingRepos[0]!;
          const agent = await findAgentByIdInRepo(target, repo);
          if (!agent) {
            console.error(`Agent not found in repository ${requestedRepoId}: ${target}`);
            process.exit(1);
          }
          meta = agent.meta as unknown as Record<string, unknown>;
        }
        try {
          const token = process.env.IB_SEAL_CAP;
          if (!token) throw new Error("internal seal capability missing, invalid, or replayed");
          // Mutation and exact postcondition verification both happen here,
          // inside the unsandboxed helper. The sandboxed parent cannot read the
          // sealed tree and receives only this command's checked status.
          const verification = await applySealCapabilityAction(action, requestedRepoId, target, token, meta);
          if (action === "write") {
            console.log(`Sealed ${target}`);
          } else if (action === "verify") {
            console.log(JSON.stringify(verification));
          } else {
            console.log(`Deleted seal for ${target}`);
          }
          process.exit(0);
        } catch (err) {
          const operation = sub === "seal" ? "seal" : sub === "verify-seal" ? "verify seal for" : "delete seal for";
          console.error(`Could not ${operation} '${target}': ${err instanceof Error ? err.message : String(err)}`);
          process.exit(1);
        }
      }

      console.error("Usage: ib sandbox refresh <agent-id> | ib sandbox refresh --all");
      process.exit(1);
    }
    case "resume": {
      const extraArgs = args.slice(2).filter((a) => a !== "--force");
      if (extraArgs.length > 0) {
        console.error(`Warning: unknown arguments ignored: ${extraArgs.join(" ")}`);
      }
      if (args[1]) {
        const { routeLifecycleThroughWatchdog } = await import("./lifecycle-broker");
        const brokered = await routeLifecycleThroughWatchdog({ op: "resume", target: args[1], resolveAddress: true });
        if (brokered) await printAndExit(brokered);
      }
      const agent = await requireAgent(args[1], await listRepos());
      const { detectAgentStates } = await import("./agents");
      // Lifecycle path: about to mutate the agent (resume). Reaping a stale
      // husk tmux session before relaunch is desired.
      await detectAgentStates([agent], { reap: true });
      const { resumeAgent } = await import("./ib-commands");
      await printAndExit(await resumeAgent(agent));
      break;
    }
    case "respawn":
    case "restart": {
      // Backs the `/respawn` and `/restart` slash commands. Resolves the
      // current agent from the explicit ID arg, or — when no arg is given
      // — from the cwd, so the slash command body can be the literal
      // string `ib respawn` with no quoting. Schedules a detached
      // worker that does the actual kill+restart so this Claude session
      // can exit cleanly. See respawnAgent() for the full design.
      const idArg = args[1];
      const repos = await listRepos();

      // @system: route to the system coordinator restart path directly.
      // The system coordinator has no Agent object (no meta.json on disk),
      // so it can't go through the regular respawnAgent flow.
      const restartSystem = async () => {
        const { discardSystemCoordinator, ensureSystemCoordinator, waitForCoordinatorPaneRegistration,
          takeCoordinatorPaneWarning } = await import("./coordinator");
        await discardSystemCoordinator();
        await ensureSystemCoordinator();
        console.log("System coordinator restart scheduled (fresh session)");
        // The local result is available now. Keep this invoking CLI alive to
        // report its bounded registration outcome before exit.
        await waitForCoordinatorPaneRegistration();
        const warning = takeCoordinatorPaneWarning();
        if (warning) console.error(warning);
      };
      if (idArg === "@system") return restartSystem();

      // Resolve target. If no ID, infer from cwd via the same mechanism
      // hooks use. This lets the slash command body call `ib respawn` with
      // no arguments — the most natural UX for a self-respawn.
      let agent: Agent | null = null;
      if (idArg) {
        agent = await requireAgent(idArg, repos);
      } else {
        const { resolveAgentFromCwd, SYSTEM_AGENT_ID } = await import("./hooks/shared");
        const resolved = resolveAgentFromCwd(process.cwd());
        if (resolved?.agentId === SYSTEM_AGENT_ID) return restartSystem();
        if (!resolved) {
          console.error("Could not detect current agent from cwd. Pass an agent ID: ib respawn <id>");
          process.exit(1);
        }
        agent = await requireAgent(resolved.agentId, repos);
      }

      const { detectAgentStates } = await import("./agents");
      // Lifecycle path: about to mutate the agent (respawn). Reaping a stale
      // husk tmux session before relaunch is desired.
      await detectAgentStates([agent], { reap: true });
      const { respawnAgent } = await import("./ib-commands");
      await printAndExit(await respawnAgent(agent));
      break;
    }
    case "respawn-self": {
      // Internal subcommand: the detached worker launched by `respawn`
      // calls this to perform the actual kill+restart from outside the
      // target agent's tmux session. Not intended for direct user use.
      const idArg = args[1];
      if (!idArg) {
        console.error("Usage: ib respawn-self <agent-id>");
        process.exit(1);
      }
      const repos = await listRepos();
      const agent = await requireAgent(idArg, repos);
      const { detectAgentStates } = await import("./agents");
      // Lifecycle path: about to mutate the agent (respawn-self). Reaping a
      // stale husk tmux session before relaunch is desired.
      await detectAgentStates([agent], { reap: true });
      const { respawnSelf } = await import("./ib-commands");
      await printAndExit(await respawnSelf(agent));
      break;
    }
    case "new-agent":
    case "new": {
      const ibArgs = args.slice(1); // strip "new-agent"/"new"

      // Parse flags first (validates syntax before repo lookup)
      const promptParts: string[] = [];
      const opts: import("./ib-commands").NewAgentOptions = {};
      let repoArg: string | undefined;
      let spawnedByAgentId: string | undefined;
      let spawnedByRepoPath: string | undefined;
      // Track whether we've seen a positional (non-flag) prompt token. Used to
      // gate the unknown-short-flag rejection so that a user CAN write a prompt
      // that starts with a dash by quoting it after the first non-flag token.
      let seenPromptToken = false;
      // Track whether an explicit -f/--file/--prompt-file was supplied. When it
      // was, its content wins over stdin (even if empty), so the heredoc stdin
      // fallback is suppressed — mirroring `send`'s "-f > stdin" precedence.
      let promptFromFile = false;
      for (let i = 0; i < ibArgs.length; i++) {
        const arg = ibArgs[i]!;
        if (arg === "--type") {
          if (!ibArgs[i + 1]) { console.error("Error: --type requires a value"); process.exit(1); }
          opts.type = ibArgs[++i];
        }
        else if (arg === "--model") {
          if (!ibArgs[i + 1]) { console.error("Error: --model requires a value"); process.exit(1); }
          if (systemCodexPolicy) throw new Error("Only the user can set --model when spawning an agent.");
          opts.model = ibArgs[++i];
        }
        else if (arg === "--effort") {
          if (!ibArgs[i + 1]) { console.error("Error: --effort requires a value"); process.exit(1); }
          opts.effort = ibArgs[++i];
        }
        else if (arg === "--manager") {
          if (!ibArgs[i + 1]) { console.error("Error: --manager requires an agent ID"); process.exit(1); }
          opts.manager = ibArgs[++i];
        }
        else if (arg === "--name") {
          if (!ibArgs[i + 1]) { console.error("Error: --name requires a value"); process.exit(1); }
          opts.name = ibArgs[++i];
        }
        else if (arg === "--repo") {
          if (!ibArgs[i + 1]) { console.error("Error: --repo requires a value"); process.exit(1); }
          repoArg = ibArgs[++i];
        }
        else if (arg === "--spawned-by") {
          if (!ibArgs[i + 1]) { console.error("Error: --spawned-by requires a value"); process.exit(1); }
          if (systemCodexPolicy) throw new Error("The system coordinator spawns as @system. Omit --spawned-by.");
          spawnedByAgentId = ibArgs[++i];
        }
        else if (arg === "--spawned-by-repo") {
          if (!ibArgs[i + 1]) { console.error("Error: --spawned-by-repo requires a value"); process.exit(1); }
          spawnedByRepoPath = ibArgs[++i];
        }
        else if (arg === "--prompt-file" || arg === "-f" || arg === "--file") {
          if (!ibArgs[i + 1]) { console.error(`Error: ${arg} requires a value`); process.exit(1); }
          const promptFilePath = ibArgs[++i]!;
          await systemCodexPolicy?.assertSystemCodexFileOperand(promptFilePath);
          const promptFile = Bun.file(promptFilePath);
          if (!(await promptFile.exists())) { console.error(`Error: prompt file not found: ${promptFilePath}`); process.exit(1); }
          promptParts.push(await promptFile.text());
          // Mark that an explicit -f/--file was supplied so it wins over stdin
          // even when its content is empty (matching `send`'s "-f > stdin"
          // precedence). Without this flag, an empty file would leave the prompt
          // blank and the stdin fallback below would incorrectly leak in.
          promptFromFile = true;
        }
        else if (arg === "--no-worktree") { opts.noWorktree = true; }
        else if (arg.startsWith("--")) {
          console.error(`Error: unknown flag '${arg}'`);
          process.exit(1);
        }
        // Reject any other `-x` short flag before we have seen a positional
        // prompt token, to catch typos like `-F /tmp/foo.md` that would
        // otherwise be silently appended to the prompt body and then rejected
        // by claude. After the first positional token, a leading `-` is just
        // part of the prompt body.
        else if (!seenPromptToken && arg.startsWith("-") && arg.length > 1) {
          console.error(`Error: unknown flag '${arg}'`);
          process.exit(1);
        }
        else {
          promptParts.push(arg);
          seenPromptToken = true;
        }
      }
      // Prompt precedence: positional tokens / -f file content > piped stdin.
      // Only fall back to reading stdin (heredoc) when NEITHER a positional
      // prompt NOR an explicit -f/--file was supplied — exactly like `ib send`,
      // where -f wins over stdin even when the file is empty. When stdin is a
      // TTY (interactive, no arg) readStdinIfPiped() returns "" and newAgent()
      // emits the existing "Error: prompt required" — preserving prior behavior.
      let prompt = promptParts.join(" ");
      if (!prompt && !promptFromFile) {
        prompt = await readStdinIfPiped();
      }

      // Validate --spawned-by / --spawned-by-repo co-dependency and construct spawnedBy
      if (spawnedByRepoPath && !spawnedByAgentId) {
        console.error("Error: --spawned-by-repo requires --spawned-by");
        process.exit(1);
      }
      const { localCliActor, cliActorId } = await import("./peers/send-caller");
      const actor = await localCliActor(process.cwd(), { forSpawn: true, checkHuman: spawnedByAgentId !== undefined });
      cliActorId(actor, spawnedByAgentId, "--spawned-by");
      const caller = actor.kind === "agent" ? actor.caller : null;
      opts._trustedCaller = caller;
      if (!caller && spawnedByAgentId && !isValidAgentId(spawnedByAgentId)) {
        console.error("Error: invalid --spawned-by agent ID");
        process.exit(1);
      }
      if (!caller && spawnedByAgentId) {
        opts.spawnedBy = {
          agent_id: spawnedByAgentId,
          repo_path: spawnedByRepoPath ?? process.cwd(),
        };
      } else if (actor.kind === "system") {
        opts.spawnedBy = { agent_id: "@system", repo_path: null };
      }

      // A SANDBOXED process cannot spawn a child itself (nested sandbox-exec is
      // refused, the proxy port cannot be bound, tmux is out of reach), so it
      // asks this agent's own — unsandboxed — watchdog to do it and waits up to
      // 30s for the answer. Returns null when this process is not sandboxed, in
      // which case we spawn directly, exactly as before. See spawn-broker.ts.
      {
        const { routeNewAgentThroughWatchdog } = await import("./spawn-broker");
        const brokered = await routeNewAgentThroughWatchdog(prompt, opts, {
          repoArg,
          spawnedByFlags: !caller && spawnedByAgentId !== undefined,
        }, { resolveCaller: async () => caller });
        if (brokered) await printAndExit(brokered);
      }

      // Determine target repo: --repo flag > cwd match > single registered repo > error
      const repos = await listRepos();
      let repoPath: string | null = null;

      if (repoArg) {
        const resolved = resolveRepo(repoArg, repos);
        if (!resolved.ok) {
          console.error(repoResolutionError(repoArg, resolved));
          process.exit(1);
        }
        repoPath = resolved.repo.path;
      } else {
        const cwd = caller?.repoPath || process.cwd();
        const cwdMatch = repos.find((r) => cwd === r.path || cwd.startsWith(r.path + "/"));
        if (cwdMatch) {
          repoPath = cwdMatch.path;
        } else if (repos.length === 1) {
          repoPath = repos[0]!.path;
        } else {
          console.error("Cannot determine target repo. Use --repo <name|path> or run from within a registered repo.");
          process.exit(1);
        }
      }

      await printAndExit(await cliActions.newAgent(repoPath, prompt, opts));
      break;
    }
    case "ack": {
      // Omit the id to acknowledge all eligible direct children (SPEC §8.5.2).
      const { ackAgent, ackAllSubagents } = await import("./ib-commands");
      if (!args[1]) {
        await printAndExit(await ackAllSubagents());
        break;
      }
      const repos = await listRepos();
      const agent = await requireAgent(args[1], repos);
      await printAndExit(await ackAgent(agent));
      break;
    }
    case "acknowledge": {
      const questionId = args[1];
      if (!questionId) {
        console.error("Usage: ib acknowledge <question-id>");
        process.exit(1);
      }
      // Find which repo has this question
      const { readPendingQuestions } = await import("./agents");
      const repos = await listRepos();
      let repoPath: string | null = null;
      for (const repo of repos) {
        const questions = await readPendingQuestions(repo.path);
        if (questions.some((q) => q.id === questionId)) {
          repoPath = repo.path;
          break;
        }
      }
      if (!repoPath) {
        if (repos.length === 0) {
          console.error("No repos registered.");
          process.exit(1);
        }
        repoPath = repos[0]!.path;
      }
      const { acknowledgeQuestion } = await import("./ib-commands");
      await printAndExit(await acknowledgeQuestion(repoPath, questionId));
      break;
    }
    case "ask": {
      // An explicit ID is optional when the caller identifies an agent.
      const askArgs = args.slice(1);
      let askAgentId: string | undefined;
      const askQuestionParts: string[] = [];
      for (let i = 0; i < askArgs.length; i++) {
        const arg = askArgs[i]!;
        if (arg === "--id") {
          askAgentId = askArgs[++i];
        } else {
          askQuestionParts.push(arg);
        }
      }
      // Question precedence: positional tokens > piped stdin. When no positional
      // question was supplied, fall back to reading stdin (heredoc), exactly like
      // `ib send`. A TTY with no arg returns "" and falls through to the existing
      // usage error below — preserving prior behavior.
      let askQuestionText = askQuestionParts.join(" ");
      if (!askQuestionText) {
        askQuestionText = await readStdinIfPiped();
      }

      const { localCliActor } = await import("./peers/send-caller");
      const actor = await localCliActor(process.cwd(), { checkHuman: askAgentId !== undefined });
      const caller = actor.kind === "agent" ? actor.caller : null;
      askAgentId ??= caller ? String(caller.meta.id) : process.cwd().match(runtimeNames.AGENT_CWD_PATTERN)?.[1];

      if (!askAgentId) {
        console.error("Error: Could not detect agent ID. Run from an agent worktree or use --id <agent-id>.");
        process.exit(1);
      }
      if (!askQuestionText) {
        console.error('Usage: ib ask [--id <agent-id>] "question"');
        process.exit(1);
      }

      const askAgent = await requireActingAgent(askAgentId, caller);
      // A sandboxed WORKTREE agent cannot record a question itself
      // (`<repo>/.itsybitsy/user-questions.json` is outside its write roots), so
      // it asks its own — unsandboxed — watchdog to do it. Null for every other
      // caller, which asks directly as before. See routeAskThroughWatchdog.
      {
        const { routeAskThroughWatchdog } = await import("./ask-broker");
        const brokered = await routeAskThroughWatchdog(askQuestionText, askAgent.id, { targetRepoPath: askAgent.repoPath, resolveCaller: async () => caller });
        if (brokered) await printAndExit(brokered);
      }

      await printAndExit(await cliActions.askQuestion(askAgent.repoPath, askAgent.id, askQuestionText));
      break;
    }
    case "log": {
      // Parse --id and --quiet flags
      const logArgs = args.slice(1);
      let logAgentId: string | undefined;
      let logQuiet = false;
      const logMessageParts: string[] = [];
      for (let i = 0; i < logArgs.length; i++) {
        const arg = logArgs[i]!;
        if (arg === "--id") {
          logAgentId = logArgs[++i];
        } else if (arg === "--quiet" || arg === "-q") {
          logQuiet = true;
        } else {
          logMessageParts.push(arg);
        }
      }
      const logMessage = logMessageParts.join(" ");

      const { localCliActor } = await import("./peers/send-caller");
      const actor = await localCliActor(process.cwd(), { checkHuman: logAgentId !== undefined });
      const caller = actor.kind === "agent" ? actor.caller : null;
      logAgentId ??= caller ? String(caller.meta.id) : process.cwd().match(runtimeNames.AGENT_CWD_PATTERN)?.[1];

      if (!logAgentId) {
        console.error("Error: Could not detect agent ID. Run from an agent worktree or use --id.");
        process.exit(1);
      }
      if (!logMessage) {
        console.error('Usage: ib log [--id <agent-id>] [--quiet] "message"');
        process.exit(1);
      }

      const { logAgent } = await import("./agent-lifecycle");
      const { agentDir } = await requireActingAgent(logAgentId, caller);
      await logAgent(agentDir, logMessage);

      if (!logQuiet) {
        console.log(logMessage);
      }
      break;
    }
    case "parse-state": {
      const { parseState } = await import("./parse-state");
      const psArgs = args.slice(1);
      let verbose = false;
      let inputFile: string | undefined;
      for (const arg of psArgs) {
        if (arg === "-v" || arg === "--verbose") verbose = true;
        else if (!arg.startsWith("-")) inputFile = arg;
      }

      let input: string;
      if (inputFile) {
        const file = Bun.file(inputFile);
        if (!(await file.exists())) {
          console.error(`Error: file not found: ${inputFile}`);
          process.exit(1);
        }
        input = await file.text();
      } else if (process.stdin.isTTY) {
        console.error("Error: no input provided. Use a file argument or pipe input.");
        console.error("Usage: ib parse-state [file] or echo 'text' | ib parse-state");
        process.exit(1);
      } else {
        // Read from stdin
        const chunks: string[] = [];
        for await (const chunk of process.stdin) {
          chunks.push(typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk));
        }
        input = chunks.join("");
      }

      const result = parseState(input);
      if (verbose) {
        console.log(`${result.state} (matched: ${result.reason})`);
      } else {
        console.log(result.state);
      }
      break;
    }
    // ── Hook subcommands (called by Claude Code's hook system) ──
    // The literal `@system` sentinel is accepted in addition to real agent IDs
    // here. It is NOT user input — it's hardcoded into the system coordinator's
    // settings.local.json by `writeCoordinatorFiles()` in coordinator.ts —
    // so allowing it doesn't widen the attack surface, and we keep
    // `isValidAgentId()` itself strict for everywhere else (spawn, registry,
    // health-check) where the value is supplied externally.
    case "hook-check-path": {
      const id = args[1];
      if (!id) { console.error("Usage: ib hook-check-path <agent-id>"); process.exit(1); }
      if (id !== SYSTEM_AGENT_ID && !isValidAgentId(id)) { console.error("Invalid agent ID"); process.exit(1); }
      const { resolveAgentDir, withHookLogging } = await import("./hooks/slow-hook-logger");
      const { hookCheckPath } = await import("./hooks/agent-path");
      const stdin = await new Response(Bun.stdin.stream()).text();
      const agentDir = resolveAgentDir(process.cwd(), id);
      await withHookLogging("hook-check-path", agentDir, stdin, () => hookCheckPath(id, stdin));
      break;
    }
    case "hook-status": {
      const id = args[1];
      if (!id) { console.error("Usage: ib hook-status <agent-id>"); process.exit(1); }
      if (id === SYSTEM_AGENT_ID) {
        const hookStartedAt = Date.now();
        await new Response(Bun.stdin.stream()).text();
        const { readSystemTurnRecord, writeSystemTurnState } = await import("./system-coordinator-state");
        // The turn-end hook can overlap with submission of the next prompt.
        if ((readSystemTurnRecord()?.at ?? 0) <= hookStartedAt) writeSystemTurnState("waiting");
        console.log("waiting");
        break;
      }
      if (!isValidAgentId(id)) { console.error("Invalid agent ID"); process.exit(1); }
      const { withHookLogging } = await import("./hooks/slow-hook-logger");
      const { hookStatus } = await import("./hooks/agent-status");
      const stdin = await new Response(Bun.stdin.stream()).text();
      const agentDir = await resolveHookLogAgentDir(process.cwd(), id);
      await withHookLogging("hook-status", agentDir, stdin, () => hookStatus(id, stdin));
      break;
    }
    case "hook-permission-denied": {
      const id = args[1];
      if (!id) { console.error("Usage: ib hook-permission-denied <agent-id>"); process.exit(1); }
      if (id !== SYSTEM_AGENT_ID && !isValidAgentId(id)) { console.error("Invalid agent ID"); process.exit(1); }
      const { withHookLogging } = await import("./hooks/slow-hook-logger");
      const { hookPermissionDenied } = await import("./hooks/permission-denied");
      const stdin = await new Response(Bun.stdin.stream()).text();
      let agentDir: string | null = null;
      try {
        agentDir = await resolveHookLogAgentDir(process.cwd(), id);
      } catch {
        // PermissionRequest is fail-closed. Attribution is best effort and
        // must never prevent the handler from emitting its structured deny.
      }
      await withHookLogging("hook-permission-denied", agentDir, stdin, () => hookPermissionDenied(id, stdin));
      break;
    }
    case "hook-mark-running": {
      const id = args[1];
      if (!id) { console.error("Usage: ib hook-mark-running <agent-id>"); process.exit(1); }
      if (id !== SYSTEM_AGENT_ID && !isValidAgentId(id)) { console.error("Invalid agent ID"); process.exit(1); }
      const { hookMarkRunning } = await import("./hooks/mark-running");
      await hookMarkRunning(id);
      break;
    }
    case "init-types":
    case "init-agent-types": {
      if (args.includes("--check")) {
        // Compare the live layer files against the embedded defaults and report
        // the paths:/sandbox: floor entries missing locally. Writes nothing;
        // exits non-zero when anything differs. A gate precondition
        // (SPEC-PATH-ALLOWLIST.md section 8; docs/SANDBOX-ROLLOUT.md).
        const { checkAgentTypeFloors } = await import("./agent-types");
        try {
          const { diffs, hasDifferences } = await checkAgentTypeFloors();
          if (!hasDifferences) {
            console.log("All local agent-type files match the embedded floor.");
          } else {
            console.log(
              "Local agent-type files are compared LITERALLY against the embedded floor;",
            );
            console.log(
              "a rewritten equivalent (e.g. an absolute form of a ~ entry) reads as missing.",
            );
            console.log("Fix missing floor entries from the embedded paths:/sandbox: blocks; remove retired keys as directed below.");
            console.log("");
            for (const diff of diffs) {
              console.log(`${diff.file}:`);
              for (const line of diff.lines) console.log(line);
            }
          }
          process.exit(hasDifferences ? 1 : 0);
        } catch (err) {
          console.error(`Error checking agent types: ${err instanceof Error ? err.message : String(err)}`);
          process.exit(1);
        }
      }
      const { initAgentTypes } = await import("./agent-types");
      try {
        const created = await initAgentTypes();
        const home = userHome();
        const typesDir = (await import("path")).join(home, ".itsybitsy", "agent-types");
        if (created.length === 0) {
          console.log(`Agent type files already present at: ${typesDir} (no files created)`);
        } else {
          console.log(`Agent type files initialized at: ${typesDir}`);
          for (const name of created) {
            console.log(`  created ${name}`);
          }
        }
      } catch (err) {
        console.error(`Error initializing agent types: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      }
      break;
    }
    case "list-types":
    case "list-agent-types": {
      const { ensureAgentTypesDir, listAgentTypes } = await import("./agent-types");
      try {
        await ensureAgentTypesDir();
        const types = await listAgentTypes();
        types.sort((a, b) => a.name.localeCompare(b.name));

        const DESC_MAX = 60;
        const truncate = (s: string): string =>
          s.length > DESC_MAX ? s.substring(0, DESC_MAX - 1) + "…" : s;

        const rows = types.map((t) => {
          const spawnable = t.spawnable === false ? "no" : "yes";
          const spawnsChildren =
            t.spawnable === false ? "-" : t.canSpawnChildren ? "yes" : "no";
          return {
            name: t.name,
            spawnable,
            spawnsChildren,
            description: truncate(t.description || ""),
          };
        });

        const headers = { name: "NAME", spawnable: "SPAWNABLE", spawnsChildren: "SPAWNS CHILDREN", description: "DESCRIPTION" };
        const nameWidth = Math.max(headers.name.length, ...rows.map((r) => r.name.length));
        const spawnableWidth = Math.max(headers.spawnable.length, ...rows.map((r) => r.spawnable.length));
        const childrenWidth = Math.max(headers.spawnsChildren.length, ...rows.map((r) => r.spawnsChildren.length));

        const pad = (s: string, w: number): string => s + " ".repeat(Math.max(0, w - s.length));

        console.log(
          `${pad(headers.name, nameWidth)}  ${pad(headers.spawnable, spawnableWidth)}  ${pad(headers.spawnsChildren, childrenWidth)}  ${headers.description}`,
        );
        for (const row of rows) {
          console.log(
            `${pad(row.name, nameWidth)}  ${pad(row.spawnable, spawnableWidth)}  ${pad(row.spawnsChildren, childrenWidth)}  ${row.description}`,
          );
        }
      } catch (err) {
        console.error(`Error listing agent types: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
      }
      break;
    }
    case "show-type":
    case "show-agent-type": {
      const name = args[1];
      if (!name || name.startsWith("--")) {
        console.error("Usage: ib show-type <name> [--json]");
        process.exit(1);
      }
      const wantJson = args.includes("--json");
      const { ensureAgentTypesDir, loadAgentType } = await import("./agent-types");
      try {
        await ensureAgentTypesDir();
        const type = await loadAgentType(name);
        if (wantJson) {
          console.log(JSON.stringify(type, null, 2));
          break;
        }
        const allow = type.permissions?.allow ?? [];
        const deny = type.permissions?.deny ?? [];
        const spawnable = type.spawnable === false ? "no" : "yes";
        const spawnsChildren =
          type.spawnable === false ? "-" : type.canSpawnChildren ? "yes" : "no";

        console.log(`NAME: ${type.name}`);
        if (type.description) console.log(`DESCRIPTION: ${type.description}`);
        console.log(`SPAWNABLE: ${spawnable}`);
        console.log(`SPAWNS CHILDREN: ${spawnsChildren}`);
        if (type.model) console.log(`MODEL: ${type.model}`);
        if (type.icon) console.log(`ICON: ${type.icon}`);
        if (type.autoprompt) console.log(`AUTOPROMPT: ${type.autoprompt}`);
        if (type.autothreshold && type.autothreshold.length > 0) {
          console.log(`AUTOTHRESHOLD: ${type.autothreshold.join(", ")}`);
        }
        if (type.paths) {
          for (const [label, entries] of [
            ["PATHS ALLOW READ", type.paths.allowRead],
            ["PATHS ALLOW WRITE", type.paths.allowWrite],
            ["PATHS DENY", type.paths.deny],
          ] as const) {
            console.log(`${label} (${entries.length}):`);
            for (const entry of entries) console.log(`  ${entry}`);
          }
        }
        if (type.repos && type.repos.length > 0) {
          console.log("REPOS:");
          for (const r of type.repos) console.log(`  ${r}`);
        }
        console.log("");
        console.log(`PERMISSIONS ALLOW (${allow.length}):`);
        for (const t of allow) console.log(`  ${t}`);
        console.log("");
        console.log(`PERMISSIONS DENY (${deny.length}):`);
        for (const t of deny) console.log(`  ${t}`);
        console.log("");
        console.log("PROMPT BODY (template — {{vars}} are substituted at spawn time):");
        console.log(type.markdownBody ?? "");
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`Error: ${msg}`);
        console.error("Run 'ib list-types' to see available agent types.");
        process.exit(1);
      }
      break;
    }
    case "list-models":
    case "models": {
      const { KNOWN_MODELS } = await import("./known-models");
      if (args.includes("--json")) {
        const enriched = KNOWN_MODELS.map((m) => ({ ...m, full: `${m.cli}:${m.model}` }));
        console.log(JSON.stringify(enriched, null, 2));
        break;
      }
      const byCli = new Map<string, typeof KNOWN_MODELS>();
      for (const entry of KNOWN_MODELS) {
        const bucket = byCli.get(entry.cli) ?? [];
        bucket.push(entry);
        byCli.set(entry.cli, bucket);
      }
      const fullWidth = Math.max(...KNOWN_MODELS.map((m) => `${m.cli}:${m.model}`.length));
      const pad = (s: string, w: number): string => s + " ".repeat(Math.max(0, w - s.length));
      const clis = Array.from(byCli.keys()).sort();
      for (let i = 0; i < clis.length; i++) {
        const cli = clis[i]!;
        if (i > 0) console.log("");
        console.log(cli.toUpperCase());
        for (const entry of byCli.get(cli)!) {
          const full = `${entry.cli}:${entry.model}`;
          if (entry.description) {
            console.log(`  ${pad(full, fullWidth)} — ${entry.description}`);
          } else {
            console.log(`  ${full}`);
          }
        }
      }
      break;
    }
    case "config": {
      const { localCliCaller } = await import("./peers/send-caller");
      if (await localCliCaller.isSystem()) throw new Error("ib config is for the user. Ask the user to inspect or change configuration.");
      const { runConfigCommand } = await import("./config-command");
      await runConfigCommand(args.slice(1));
      break;
    }
    case "hooks": {
      // Nested subcommands under "hooks"
      const subcommand = args[1];
      switch (subcommand) {
        case "intercept-task": {
          const agentIdArg = args[2];
          const { withHookLogging } = await import("./hooks/slow-hook-logger");
          const { hookInterceptTask } = await import("./hooks/intercept-task");
          const stdin = await new Response(Bun.stdin.stream()).text();
          const agentDir = await resolveHookLogAgentDir(process.cwd(), agentIdArg);
          await withHookLogging("intercept-task", agentDir, stdin, () => hookInterceptTask(stdin, agentIdArg));
          break;
        }
        case "session-start": {
          const { resolveAgentDir, withHookLogging } = await import("./hooks/slow-hook-logger");
          const { hookSessionStart } = await import("./hooks/session-start");
          const stdin = await new Response(Bun.stdin.stream()).text();
          const agentDir = resolveAgentDir(process.cwd());
          const agentIdArg = args[2]; // optional: ib hooks session-start <agentId>
          await withHookLogging("session-start", agentDir, stdin, () => hookSessionStart(stdin, agentIdArg));
          break;
        }
        case "main-path": {
          const { resolveAgentDir, withHookLogging } = await import("./hooks/slow-hook-logger");
          const { hookMainPath } = await import("./hooks/main-path");
          const stdin = await new Response(Bun.stdin.stream()).text();
          const agentDir = resolveAgentDir(process.cwd());
          await withHookLogging("main-path", agentDir, stdin, () => hookMainPath(stdin));
          break;
        }
        case "inject-status": {
          const { resolveAgentDir, withHookLogging } = await import("./hooks/slow-hook-logger");
          const { hookInjectStatus } = await import("./hooks/inject-status");
          const stdin = await new Response(Bun.stdin.stream()).text();
          const agentDir = resolveAgentDir(process.cwd());
          const statusFlags = args.slice(2);
          let mode: "full" | "if-changed" | "brief" = "full";
          let visible = false;
          for (const flag of statusFlags) {
            if (flag === "--full") mode = "full";
            else if (flag === "--if-changed") mode = "if-changed";
            else if (flag === "--brief") mode = "brief";
            else if (flag === "--visible") visible = true;
          }
          await withHookLogging("inject-status", agentDir, stdin, () => hookInjectStatus({ mode, visible }, stdin));
          break;
        }
        case "inject-timestamp": {
          const agentIdArg = args[2];
          if (agentIdArg !== undefined && !isValidAgentId(agentIdArg)) {
            console.error("Invalid agent ID");
            process.exit(1);
          }
          const { withHookLogging } = await import("./hooks/slow-hook-logger");
          const { hookInjectTimestamp } = await import("./hooks/inject-timestamp");
          const stdin = await new Response(Bun.stdin.stream()).text();
          const agentDir = await resolveHookLogAgentDir(process.cwd(), agentIdArg);
          await withHookLogging("inject-timestamp", agentDir, stdin, () => hookInjectTimestamp(stdin, undefined, agentIdArg));
          break;
        }
        case "statusline": {
          // Claude Code statusLine command, not a hook event: it runs on every
          // statusline update, so it skips withHookLogging. It records the
          // input's rate_limits, then prints the user's own statusline.
          const { hookStatusline } = await import("./hooks/statusline");
          const stdin = await new Response(Bun.stdin.stream()).text();
          const { output, exitCode } = await hookStatusline(stdin, args[2]);
          // Bun.write (not console.log): the output is passed through
          // byte-for-byte, with no added newline, and is flushed before exit.
          if (output) await Bun.write(Bun.stdout, output);
          process.exit(exitCode);
        }
        case "codex-pre-tool-use":
        case "codex-session-start":
        case "codex-user-prompt-submit":
        case "codex-pre-model-request":
        case "codex-stop": {
          // Codex's hook contract is FAIL-OPEN — any non-zero exit / thrown
          // error / unsupported decision means the tool call PROCEEDS.
          // Dispatcher-level argv parsing + import errors must be caught and
          // converted to a valid no-op/deny payload + exit 0. See
          // src/hooks/codex-dispatcher.ts for the load-bearing logic.
          const event = subcommand.replace(/^codex-/, "") as
            | "pre-tool-use"
            | "session-start"
            | "user-prompt-submit"
            | "pre-model-request"
            | "stop";
          const id = args[2];
          const dryRun = args.slice(3).includes("--dry-run");
          const guarded = !dryRun && (event === "pre-tool-use" || event === "user-prompt-submit") &&
            (id === SYSTEM_AGENT_ID || process.env[runtimeNames.REPO_CODEX_LAUNCH_ID_ENV] !== undefined);
          // Codex times out its child after 30 seconds. A coordinator hook
          // must exit with the blocking status before that fail-open timeout.
          const deadline = guarded ? setTimeout(() => process.exit(2), 15_000) : undefined;
          const { runCodexDispatcher } = await import("./hooks/codex-dispatcher");
          const { exitCode } = await runCodexDispatcher(event, id, { dryRun });
          clearTimeout(deadline);
          process.exit(exitCode);
        }
        case "agy-pre-tool-use":
        case "agy-pre-invocation":
        case "agy-stop": {
          // agy's hook contract is FAIL-CLOSED — a crash / non-JSON / {} /
          // timeout all deny the tool call. The dispatcher still wraps argv
          // parsing + the lazy handler import so those become an explicit deny
          // (PreToolUse) or a valid no-op (PreInvocation / Stop) + exit 0. See
          // src/hooks/agy-dispatcher.ts. Only --dry-run may exit non-zero.
          const event = subcommand.replace(/^agy-/, "") as
            | "pre-tool-use"
            | "pre-invocation"
            | "stop";
          const id = args[2];
          const dryRun = args.slice(3).includes("--dry-run");
          const { runAgyDispatcher } = await import("./hooks/agy-dispatcher");
          const { exitCode } = await runAgyDispatcher(event, id, { dryRun });
          process.exit(exitCode);
        }
        case "install": {
          const { installSafetyHooks } = await import("./ib-commands");
          await printAndExit(await installSafetyHooks(process.cwd()));
          break;
        }
        case "uninstall": {
          const { uninstallSafetyHooks } = await import("./ib-commands");
          await printAndExit(await uninstallSafetyHooks(process.cwd()));
          break;
        }
        case "status": {
          const { hooksStatus } = await import("./ib-commands");
          await printAndExit(await hooksStatus(process.cwd()));
          break;
        }
        case "intercept-install": {
          const { installInterceptHook } = await import("./ib-commands");
          await printAndExit(await installInterceptHook(process.cwd()));
          break;
        }
        case "intercept-uninstall": {
          const { uninstallInterceptHook } = await import("./ib-commands");
          await printAndExit(await uninstallInterceptHook(process.cwd()));
          break;
        }
        case "intercept-status": {
          const { interceptHooksStatus } = await import("./ib-commands");
          await printAndExit(await interceptHooksStatus(process.cwd()));
          break;
        }
        default:
          console.error(`Unknown hooks subcommand: ${subcommand}`);
          console.error("Available: intercept-task, session-start, main-path, inject-status, inject-timestamp, statusline, codex-pre-tool-use, codex-session-start, codex-user-prompt-submit, codex-stop, codex-pre-model-request, agy-pre-tool-use, agy-pre-invocation, agy-stop, install, uninstall, status, intercept-install, intercept-uninstall, intercept-status");
          process.exit(1);
      }
      break;
    }
    case "team": {
      const sub = args[1];
      const teamUsage =
        "Usage: ib team <create|add|remove|list|delete> ...\n" +
        "  ib team create <name>\n" +
        "  ib team add <name> <agent-id>\n" +
        "  ib team remove <name> <agent-id>\n" +
        "  ib team list\n" +
        "  ib team delete <name>";
      if (!sub) {
        console.error(teamUsage);
        process.exit(1);
      }
      const repos = await listRepos();
      const {
        teamCreate,
        teamAdd,
        teamRemove,
        teamList,
        teamDelete,
      } = await import("./ib-commands");
      switch (sub) {
        case "create": {
          const name = args[2];
          if (!name) {
            console.error("Usage: ib team create <name>");
            process.exit(1);
          }
          // createdBy is left "" for human CLI creation (§16 DETAIL 7).
          const { cliActorId, localCliActor } = await import("./peers/send-caller");
          await printAndExit(await teamCreate(name, { createdBy: cliActorId(await localCliActor(process.cwd(), { checkHuman: true })) }));
          break;
        }
        case "add": {
          const name = args[2];
          const agentId = args[3];
          if (!name || !agentId) {
            console.error("Usage: ib team add <name> <agent-id>");
            process.exit(1);
          }
          await printAndExit(await teamAdd(name, agentId, repos));
          break;
        }
        case "remove": {
          const name = args[2];
          const agentId = args[3];
          if (!name || !agentId) {
            console.error("Usage: ib team remove <name> <agent-id>");
            process.exit(1);
          }
          await printAndExit(await teamRemove(name, agentId, repos));
          break;
        }
        case "list": {
          await printAndExit(await teamList());
          break;
        }
        case "delete": {
          const name = args[2];
          if (!name) {
            console.error("Usage: ib team delete <name>");
            process.exit(1);
          }
          await printAndExit(await teamDelete(name));
          break;
        }
        default: {
          console.error(`Error: unknown team subcommand '${sub}'`);
          console.error(teamUsage);
          process.exit(1);
        }
      }
      break;
    }
    case "roster": {
      const name = args[1];
      if (!name) {
        console.error("Usage: ib roster <name>");
        process.exit(1);
      }
      const { routeReadThroughWatchdog } = await import("./read-broker");
      const brokered = await routeReadThroughWatchdog({ op: "roster", team: name });
      if (brokered) await printAndExit(brokered);
      const repos = await listRepos();
      const { roster } = await import("./ib-commands");
      await printAndExit(await roster(name, repos));
      break;
    }
    case "peer": {
      // Never loads the iroh addon (src/peers/peer-command.ts).
      const { runPeerCommand } = await import("./peers/peer-command");
      const code = await runPeerCommand(args.slice(1));
      if (code !== 0) process.exit(code);
      break;
    }
    case "move": {
      // A check, or with --commits a carry that writes objects and a hidden ref
      // on the receiving machine (SPEC §20.4 "Moving agents", "Carrying
      // commits"); ib watch does the peer work, so this never loads the iroh addon.
      const { localMoveCliDeps, runMove } = await import("./peers/cli-move");
      const controller = new AbortController();
      const interrupt = () => controller.abort();
      process.on("SIGINT", interrupt);
      try {
        await printAndExit(await runMove(args.slice(1), await localMoveCliDeps(), controller.signal));
      } finally { process.off("SIGINT", interrupt); }
      break;
    }
    case "export-logs": {
      // Never loads the iroh addon (src/peers/export-logs.ts).
      const { parseExportLogsArgs, runExportLogs } = await import("./peers/export-logs");
      const exportArgs = args.slice(1);
      if (systemCodexPolicy) {
        const parsed = parseExportLogsArgs(exportArgs);
        if (!("error" in parsed) && parsed.out) await systemCodexPolicy.assertSystemCodexFileOperand(parsed.out, "Write");
      }
      const code = await runExportLogs(exportArgs);
      if (code !== 0) process.exit(code);
      break;
    }
    case "tgallow": {
      const id = args[1];
      if (!id) {
        console.error("Usage: ib tgallow <chat_id>");
        process.exit(1);
      }
      const { addChat, isGroupShaped } = await import("./channels/access");
      const added = await addChat(id);
      if (added) {
        console.log(`added: ${id}`);
        if (isGroupShaped(id)) {
          console.log(`warning: ${id} looks like a group/supergroup id (starts with "-"). Phase 5 only routes 1:1 DMs.`);
        }
      } else {
        console.log(`already allowed: ${id}`);
      }
      break;
    }
    case "tgdeny": {
      const id = args[1];
      if (!id) {
        console.error("Usage: ib tgdeny <chat_id>");
        process.exit(1);
      }
      const { removeChat } = await import("./channels/access");
      const removed = await removeChat(id);
      console.log(removed ? `removed: ${id}` : `not present: ${id}`);
      break;
    }
    case "tgsend": {
      const text = args[1];
      if (!text) {
        console.error("Usage: ib tgsend <text>");
        process.exit(1);
      }
      const { telegramSend } = await import("./ib-commands");
      const result = await telegramSend(text);
      if (result.ok) {
        console.log(result.message);
      } else {
        console.error(result.message);
        process.exit(1);
      }
      break;
    }
    case "tgreact": {
      // Usage: ib tgreact <emoji> [--message-id <id>]
      //        ib tgreact --clear [--message-id <id>]
      let emojiArg: string | null | undefined;
      let messageId: number | undefined;
      let clear = false;
      for (let i = 1; i < args.length; i++) {
        const a = args[i];
        if (a === "--message-id" || a === "-m") {
          const val = args[i + 1];
          if (val === undefined) {
            console.error("Usage: ib tgreact <emoji> [--message-id <id>]");
            process.exit(1);
          }
          const parsed = Number(val);
          if (!Number.isInteger(parsed) || parsed <= 0) {
            console.error(`Invalid --message-id: ${val} (expected a positive integer)`);
            process.exit(1);
          }
          messageId = parsed;
          i++;
        } else if (a === "--clear") {
          clear = true;
        } else if (emojiArg === undefined) {
          emojiArg = a;
        }
      }
      if (!clear && (emojiArg === undefined || emojiArg === "")) {
        console.error("Usage: ib tgreact <emoji> [--message-id <id>]   (or --clear to remove the reaction)");
        process.exit(1);
      }
      const { telegramReact } = await import("./ib-commands");
      const result = await telegramReact(clear ? null : (emojiArg as string), { messageId });
      if (result.ok) {
        console.log(result.message);
      } else {
        console.error(result.message);
        process.exit(1);
      }
      break;
    }
    case "tgsendfile": {
      // Usage: ib tgsendfile <path> [caption] [--photo | --document]
      let filePath: string | undefined;
      let caption: string | undefined;
      let kind: "photo" | "document" = "document"; // default preserves exact bytes
      for (let i = 1; i < args.length; i++) {
        const a = args[i]!;
        if (a === "--photo") {
          kind = "photo";
        } else if (a === "--document") {
          kind = "document";
        } else if (filePath === undefined) {
          filePath = a;
        } else if (caption === undefined) {
          caption = a;
        }
      }
      if (filePath === undefined || filePath === "") {
        console.error("Usage: ib tgsendfile <path> [caption] [--photo | --document]");
        process.exit(1);
      }
      await systemCodexPolicy?.assertSystemCodexFileOperand(filePath);
      const { telegramSendFile } = await import("./ib-commands");
      const result = await telegramSendFile(filePath, { caption, kind });
      if (result.ok) {
        console.log(result.message);
      } else {
        console.error(result.message);
        process.exit(1);
      }
      break;
    }
    case "tgtyping": {
      // An already-running Claude coordinator can still have this hook installed.
      break;
    }
    default: {
      printUsage();
      break;
    }
  }
}

// Only dispatch when this module IS the entry point — true for
// `bun run src/index.ts` and for a binary compiled from this file (package.json's
// `build` script), false when a test imports a symbol from here.
//
// NOTE: this guard alone is NOT enough to keep the CLI working. AGENTS.md builds
// the binary from the ROOT `index.ts` shim, which merely re-exports this module;
// through that entry `import.meta.main` is false here and the CLI would dispatch
// nothing at all. The root shim therefore carries its own guarded `main()` call.
// Both entry points are covered by tests in src/index.test.ts.
//
// Without the guard, `import { collectAgents } from "./index"` in a test runs
// main() inside the test runner, with `command` bound to process.argv[2] —
// which under `bun test` is whatever filter the developer typed. `bun test`
// with no filter lands on the default branch and merely prints usage into the
// test output, but `bun test watchdog` would start the real watchdog loop in
// the test process, and `bun test state` / `list` / `status` / `diff` / `send`
// / `merge` / `push` / `pull` / `nuke` / `remove` would run those commands for real
// against the developer's actual repos. main() is also async and can call
// process.exit(), so it raced the tests it was running alongside.
if (import.meta.main) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
