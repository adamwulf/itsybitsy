/**
 * Phase 21b: Stop hook — agent nudging.
 * Detects agent state from last_assistant_message or tmux output,
 * then takes appropriate action (nudge, notify manager, remind commit, etc.).
 */

import { join, dirname, basename } from "path";
import { readdir, readFile, writeFile, mkdir, access } from "fs/promises";
import { logAgent } from "../agent-lifecycle";
import { metadataCliOrClaude } from "../agent-cli";
import { parseState } from "../parse-state";
import { captureTmuxOutput } from "../tmux-poller";
import { isValidAgentId, isValidTmuxSession } from "../validation";
import { writeAgentState, hasBackgroundTasks, isRecentlyCreated, currentAck, readAgentAck } from "../agents";
import type { MetaState } from "../agents";
import { notificationAckGuard, WATCHDOG_SENTINEL, withAckHint } from "../watchdog";
import { resolveBoundHookAgent } from "./agent-context";

// ── Types ────────────────────────────────────────────────────────────────────

export interface StopHookResult {
  state: string;
  action:
    | "none"
    | "nudge"
    | "notify_manager"
    | "remind_commit"
    | "remind_children"
    | "debounced";
  message?: string;
}

export interface ProcessStopHookOpts {
  captureOutput?: () => Promise<string | null>;
  checkGitStatus?: () => Promise<string>;
  getChildState?: (tmuxSession: string) => Promise<string>;
  now?: number;
}

// ── detectStateFromMessage ───────────────────────────────────────────────────

/**
 * Detect state from last_assistant_message (pure function, no I/O).
 * Returns 'waiting', 'complete', or '' (empty = fall through).
 */
export function detectStateFromMessage(lastMessage: string): string {
  const lines = lastMessage.split("\n");
  // Find last non-empty line
  let lastLine = "";
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmed = (lines[i] ?? "").trim();
    if (trimmed !== "") {
      lastLine = trimmed;
      break;
    }
  }

  if (lastLine === "WAITING") return "waiting";
  if (lastLine === "I HAVE COMPLETED THE GOAL") return "complete";
  return "";
}

// ── processStopHook ──────────────────────────────────────────────────────────

/**
 * Core testable logic for the stop hook.
 * Uses deterministic state from last_assistant_message exclusively — no tmux fallback.
 */
export async function processStopHook(
  agentId: string,
  lastMessage: string,
  agentDir: string,
  agentsDir: string,
  opts?: ProcessStopHookOpts,
): Promise<StopHookResult> {
  // 1. Determine state from last_assistant_message
  const detected = detectStateFromMessage(lastMessage);
  const state: MetaState = detected === "waiting" ? "waiting"
    : detected === "complete" ? "complete"
    : "running";

  // 2. Write state to meta.json (deterministic — always writes)
  await writeAgentState(agentDir, state);

  // 3. Save debug capture
  try {
    const debugDir = join(agentDir, "debug-logs");
    await mkdir(debugDir, { recursive: true });
    const timestamp = Math.floor(Date.now() / 1000);
    const debugPath = join(debugDir, `stop-${timestamp}-${state}.txt`);
    const debugParts: string[] = [];
    debugParts.push("--- deterministic state ---");
    debugParts.push(`${state} (from last_assistant_message)`);
    debugParts.push("");
    debugParts.push("--- last_assistant_message ---");
    debugParts.push(lastMessage || "(no message)");
    await writeFile(debugPath, debugParts.join("\n"));
  } catch {
    /* ignore debug write failures */
  }

  // 4. Log
  await logAgent(agentDir, `[hook] Stop hook triggered, state=${state}`);

  // ── State actions ──────────────────────────────────────────────────────

  if (state === "running") {
    // Check for background tasks (⏵⏵ pattern in recent tmux output).
    let bgOutput: string | null = null;
    if (opts?.captureOutput) {
      bgOutput = await opts.captureOutput();
    } else {
      try {
        const metaPath = join(agentDir, "meta.json");
        const metaRaw = await readFile(metaPath, "utf-8");
        const meta = JSON.parse(metaRaw);
        if (meta.tmux_session) {
          if (!isValidTmuxSession(meta.tmux_session)) {
            console.error(`[agent-status] Invalid tmux session name: ${meta.tmux_session}`);
          } else {
            bgOutput = await captureTmuxOutput(meta.tmux_session, 15);
          }
        }
      } catch { /* ignore */ }
    }
    if (bgOutput && hasBackgroundTasks(bgOutput)) {
      return { state, action: "none" };
    }
    // Fall through to nudge handling below
  }

  if (state === "running") {
    return await handleNudge(agentId, agentDir, state, opts?.now);
  }

  if (state === "complete") {
    // Check uncommitted changes
    let porcelain = "";
    if (opts?.checkGitStatus) {
      porcelain = await opts.checkGitStatus();
    } else {
      try {
        const repoDir = join(agentDir, "repo");
        const proc = Bun.spawn(
          ["git", "-C", repoDir, "status", "--porcelain"],
          { stdout: "pipe", stderr: "pipe" },
        );
        porcelain = await new Response(proc.stdout).text();
        await proc.exited;
      } catch {
        /* ignore */
      }
    }

    if (porcelain.trim() !== "") {
      return {
        state,
        action: "remind_commit",
        message:
          "You have uncommitted changes. Please commit your work using git add && git commit before completing.",
      };
    }

    const meta = await readMeta(agentDir);
    const ack = currentAck(meta, dirname(dirname(agentsDir)));

    if (meta?.manager && await isManagerActive(agentsDir, meta.manager)) {
      if (ack) return await ackSuppressed(agentDir, state, ack.by);
      return {
        state,
        action: "notify_manager",
        message: withAckHint(`Your subtask ${agentId} just completed`, agentId),
      };
    }

    // No manager (or manager is archived/missing) — check for unfinished children
    const unfinishedChildren = await findUnfinishedChildren(
      agentsDir,
      agentId,
      opts?.getChildState ? { getChildState: opts.getChildState } : undefined,
    );
    if (unfinishedChildren.length > 0) {
      const childCount = unfinishedChildren.length;
      const childList = unfinishedChildren.join(", ");
      const acked = await findAckedChildren(agentsDir, agentId, unfinishedChildren);
      const guidance = acked.length === 0
        ? "Before you can complete, you must merge or retire each sub-agent using 'ib merge <id>' or 'ib retire <id>'."
        : `${acked.join(", ")} ${acked.length === 1 ? "is" : "are"} acknowledged with 'ib ack' for human review. You cannot complete while ${acked.length === 1 ? "it is" : "they are"} open. End your turn with WAITING instead.`;
      return {
        state,
        action: "remind_children",
        message: `You have ${childCount} unfinished sub-agent(s) that need attention: ${childList}. ${guidance} Use 'ib list' to check their status, 'ib look <id>' to see their output, 'ib status <id>' for their commits, and 'ib diff <id>' to review their changes.`,
      };
    }

    if (ack) return await ackSuppressed(agentDir, state, ack.by);
    return { state, action: "none" };
  }

  if (state === "waiting") {
    const meta = await readMeta(agentDir);
    const ack = currentAck(meta, dirname(dirname(agentsDir)));
    if (ack) return await ackSuppressed(agentDir, state, ack.by);

    if (meta?.manager && await isManagerActive(agentsDir, meta.manager)) {
      // Suppress upward notification if the agent still has work in flight
      // (background shell or an active direct child). See SPEC.md §8.5.1.
      // `waiting` / `complete` children do NOT count as active — see
      // hasActiveChildren for rationale.
      let waitingBgOutput: string | null = null;
      if (opts?.captureOutput) {
        waitingBgOutput = await opts.captureOutput();
      } else if (meta.tmux_session) {
        if (!isValidTmuxSession(meta.tmux_session)) {
          console.error(`[agent-status] Invalid tmux session name: ${meta.tmux_session}`);
        } else {
          try {
            waitingBgOutput = await captureTmuxOutput(meta.tmux_session, 15);
          } catch {
            /* ignore — fall through to active-children check */
          }
        }
      }
      if (waitingBgOutput && hasBackgroundTasks(waitingBgOutput)) {
        return { state, action: "none" };
      }
      if (await hasActiveChildren(agentId, agentsDir)) {
        return { state, action: "none" };
      }
      return {
        state,
        action: "notify_manager",
        message: withAckHint(`Your subtask ${agentId} is now waiting for input`, agentId),
      };
    }

    return { state, action: "none" };
  }

  // All other states
  return { state, action: "none" };
}

// ── Helpers ──────────────────────────────────────────────────────────────────

async function handleNudge(
  agentId: string,
  agentDir: string,
  state: string,
  now?: number,
): Promise<StopHookResult> {
  const nudgePath = join(agentDir, "last-nudge");
  const currentTime = now ?? Math.floor(Date.now() / 1000);

  // Read last-nudge timestamp
  let lastNudgeTime = 0;
  try {
    const content = await readFile(nudgePath, "utf-8");
    lastNudgeTime = parseInt(content.trim(), 10);
    if (isNaN(lastNudgeTime)) lastNudgeTime = 0;
  } catch {
    /* file doesn't exist */
  }

  // Debounce: less than 5s since last nudge
  if (lastNudgeTime > 0 && currentTime - lastNudgeTime < 5) {
    return { state, action: "debounced" };
  }

  // Write current timestamp
  try {
    await writeFile(nudgePath, String(currentTime));
  } catch {
    /* ignore */
  }

  return {
    state,
    action: "nudge",
    message:
      "Resume your work, or end with 'WAITING' or 'I HAVE COMPLETED THE GOAL' as your final line.",
  };
}

/**
 * A current `ib ack` covers automatic notices about this state (§8.5.2).
 */
async function ackSuppressed(agentDir: string, state: MetaState, acknowledgedBy: string): Promise<StopHookResult> {
  await logAgent(agentDir, `[hook] ${state} notification suppressed: acknowledged with ib ack by ${acknowledgedBy}`);
  return { state, action: "none" };
}

/** The direct children in `childIds` with a current `ib ack`. */
async function findAckedChildren(agentsDir: string, parentId: string, childIds: string[]): Promise<string[]> {
  const acked: string[] = [];
  for (const id of childIds) {
    const meta = await readMeta(join(agentsDir, id));
    if (meta?.manager === parentId && currentAck(meta, dirname(dirname(agentsDir)))) acked.push(id);
  }
  return acked;
}

async function readMeta(
  agentDir: string,
): Promise<{ manager?: string; tmux_session?: string; queue_key?: string; model?: string; archived?: boolean } | null> {
  try {
    const metaPath = join(agentDir, "meta.json");
    const raw = await readFile(metaPath, "utf-8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Check if a manager agent exists and is not archived.
 * Returns false if the manager's directory doesn't exist, meta.json is missing/malformed,
 * or the manager has been archived.
 */
async function isManagerActive(agentsDir: string, managerId: string): Promise<boolean> {
  const managerMeta = await readMeta(join(agentsDir, managerId));
  if (!managerMeta) return false;
  if (managerMeta.archived) return false;
  return true;
}

/** States stored in meta.json that count as "unfinished" */
const UNFINISHED_META_STATES = new Set(["running", "waiting", "complete"]);

/**
 * Options for hasActiveChildren. `getChildState` is retained for signature
 * parity with findUnfinishedChildren but is not used by the default
 * implementation — `hasActiveChildren` reads stored `meta.state` directly
 * rather than invoking per-child tmux captures (this predicate is called on
 * every waiting stop-hook and every 5s watchdog tick; latency matters).
 */
export interface HasActiveChildrenOpts {
  getChildState?: (tmuxSession: string) => Promise<string>;
}

/**
 * Predicate: does the parent `agentId` have any direct child that is still
 * actively doing work?
 *
 * A child is active iff all of:
 *   - `meta.manager === agentId`
 *   - `!meta.archived`
 *   - `meta.state === "running"` OR `isRecentlyCreated(meta.created_epoch)`
 *
 * Children in `waiting`, `complete`, or `stopped` do NOT count as active.
 * `waiting` is excluded to prevent transitive-waiting deadlocks where every
 * node in a chain is parked; `complete` is excluded because the user still
 * needs to merge/retire those children. `compacting` / `rate_limited` are
 * transient tmux overrides — the stored `meta.state` is still `"running"`
 * for those, so they are counted as active without a per-child tmux call.
 *
 * Fail-open: returns `false` on I/O errors so notification is not suppressed
 * when we lack information.
 */
export async function hasActiveChildren(
  agentId: string,
  agentsDir: string,
  _opts?: HasActiveChildrenOpts,
): Promise<boolean> {
  try {
    const entries = await readdir(agentsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const childDir = join(agentsDir, entry.name);
      const metaPath = join(childDir, "meta.json");
      try {
        const raw = await readFile(metaPath, "utf-8");
        const meta = JSON.parse(raw);
        if (meta.manager !== agentId) continue;
        if (meta.archived) continue;
        if (meta.state === "running") return true;
        if (isRecentlyCreated(meta.created_epoch)) return true;
      } catch {
        /* skip malformed meta */
      }
    }
  } catch {
    /* fail-open: agentsDir may not exist or be unreadable */
    return false;
  }
  return false;
}

/**
 * Find children of a parent agent that are still unfinished.
 * Uses meta.json state + tmux session existence (no full tmux parsing).
 * Unfinished = meta.json state is running/waiting/complete AND tmux session exists,
 * OR agent is recently created (< 6s).
 */
export async function findUnfinishedChildren(
  agentsDir: string,
  parentId: string,
  opts?: { getChildState?: (tmuxSession: string) => Promise<string> },
): Promise<string[]> {
  const unfinished: string[] = [];
  try {
    const entries = await readdir(agentsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const childDir = join(agentsDir, entry.name);
      const metaPath = join(childDir, "meta.json");
      try {
        const raw = await readFile(metaPath, "utf-8");
        const meta = JSON.parse(raw);
        if (meta.manager !== parentId) continue;
        if (meta.archived) continue;

        // Check if recently created (< 6s) — always unfinished
        if (isRecentlyCreated(meta.created_epoch)) {
          unfinished.push(entry.name);
          continue;
        }

        // For test injection: use getChildState if provided
        if (opts?.getChildState) {
          const tmuxSession = meta.tmux_session;
          if (tmuxSession && isValidTmuxSession(tmuxSession)) {
            const childState = await opts.getChildState(tmuxSession);
            if (UNFINISHED_META_STATES.has(childState) || childState === "creating") {
              unfinished.push(entry.name);
            }
          }
          continue;
        }

        // Check tmux session existence
        const tmuxSession = meta.tmux_session;
        if (!tmuxSession || !isValidTmuxSession(tmuxSession)) {
          // No tmux session → stopped → not unfinished
          continue;
        }

        const output = await captureTmuxOutput(tmuxSession);
        if (output === null) {
          // Tmux session doesn't exist → stopped → not unfinished
          continue;
        }

        // Tmux exists — read state from meta.json
        const metaState = meta.state;
        if (metaState && UNFINISHED_META_STATES.has(metaState)) {
          unfinished.push(entry.name);
        } else if (!metaState) {
          // Legacy: no state field, tmux exists → treat as running (unfinished)
          unfinished.push(entry.name);
        }
      } catch {
        /* skip malformed meta */
      }
    }
  } catch {
    /* agentsDir may not exist */
  }
  return unfinished;
}

// ── CLI entry point ──────────────────────────────────────────────────────────

/**
 * CLI entry point for the stop hook.
 * Reads stdin JSON, processes the hook, and executes tmux actions.
 */
export async function hookStatus(
  agentId: string,
  rawStdin?: string,
  deps: { resolveAgent?: typeof resolveBoundHookAgent } = {},
): Promise<void> {
  // Read stdin (use pre-read value if provided)
  const stdinText = rawStdin ?? await new Response(Bun.stdin.stream()).text();
  let lastMessage = "";
  try {
    const parsed = JSON.parse(stdinText);
    lastMessage = parsed.last_assistant_message ?? "";
  } catch {
    /* stdin may not be valid JSON */
  }

  // Bind the explicit hook identity to a unique registered agent. Worktree
  // agents must be inside their canonical registered worktree; worktree:false
  // agents must match the recorded live Claude process ancestry. Never fall
  // back to a cwd-shaped identity when explicit authentication fails.
  const cwd = process.cwd();
  let bound;
  try {
    bound = await (deps.resolveAgent ?? resolveBoundHookAgent)(agentId, cwd);
  } catch {
    console.log("unknown");
    return;
  }
  const { agentDir, agentsDir } = bound;

  const result = await processStopHook(
    agentId,
    lastMessage,
    agentDir,
    agentsDir,
  );

  // Schedule delayed recheck if debounced (31a)
  if (result.action === "debounced" && isValidAgentId(agentId)) {
    const recheckFile = join(agentDir, "nudge-recheck");
    let recheckExists = false;
    try {
      await access(recheckFile);
      recheckExists = true;
    } catch {
      /* doesn't exist */
    }
    if (!recheckExists) {
      try {
        await writeFile(recheckFile, "1");
        const proc = Bun.spawn(
          [
            "bash",
            "-c",
            `sleep 5 && rm -f "${recheckFile}" && ib hooks agent-status "${agentId}"`,
          ],
          { stdout: "ignore", stderr: "ignore", stdin: "ignore" },
        );
        proc.unref();
      } catch {
        /* ignore spawn failures */
      }
    }
  }

  // Execute tmux actions and print state
  await executeResultActions(result, agentDir, agentsDir);
}

/**
 * Execute tmux actions based on the stop hook result.
 * Extracted from hookStatus for testability.
 * Returns "ok" on success, or an error string if validation fails.
 */
export async function executeResultActions(
  result: StopHookResult,
  agentDir: string,
  agentsDir: string,
): Promise<string> {
  const meta = await readMeta(agentDir);
  const tmuxSession = meta?.tmux_session as string | undefined;

  if (tmuxSession && !isValidTmuxSession(tmuxSession)) {
    console.error(`[agent-status] Invalid tmux session name: ${tmuxSession}`);
    console.log(result.state);
    return "invalid_session";
  }

  // The repo root is three levels up from <repoPath>/.itsybitsy/agents/<id>.
  // (agentDir → agents dir → .itsybitsy → repo root.)
  const repoPath = dirname(dirname(agentsDir));
  const agentId = basename(agentDir);

  if (
    result.message &&
    (result.action === "nudge" ||
      result.action === "remind_commit" ||
      result.action === "remind_children")
  ) {
    if (tmuxSession) {
      // Route the self-nudge through the per-agent outbox queue so it can't
      // collide with a concurrent `ib send` to this same agent. Attribute the
      // nudge to the watchdog sentinel so it is delivered as
      // `[sent by watchdog]: <message>` — the same prefix every genuine
      // watchdog send already carries. This lets the recipient tell a system
      // nudge apart from a human console send: without the prefix, an agent
      // that had just asked the user a question could misread the unprefixed
      // `Resume your work...` nudge as the answer to its own question and act
      // on it. `sendMessage` writes state:"running" for the recipient on
      // success, but we also retain the explicit write below to preserve the
      // historical unconditional state-write behavior of this hook.
      const recipient = buildHookAgent(agentId, repoPath, tmuxSession, meta);
      const { sendMessage } = await import("../ib-commands");
      await sendMessage(recipient, result.message, { fromAgent: WATCHDOG_SENTINEL, cwd: "/", watchdogNotice: {} });
      // Mark the recipient as running — the message has been delivered and the
      // agent is about to start working again. Without this, meta.state stays
      // stale ('waiting'/'complete') until the next Stop hook fires.
      if (metadataCliOrClaude(recipient.meta.model) !== "agy") await writeAgentState(agentDir, "running");
    }
  } else if (result.action === "notify_manager" && result.message) {
    // The manager may have acknowledged the state after processStopHook read it.
    const ack = currentAck(meta, repoPath);
    if (ack?.state === result.state) {
      await ackSuppressed(agentDir, ack.state, ack.by);
      console.log(result.state);
      return "ok";
    }
    const managerId = meta?.manager as string | undefined;
    if (managerId) {
      if (!isValidAgentId(managerId)) {
        console.error(`Invalid manager agent ID: ${managerId}`);
        console.log(result.state);
        return `invalid_manager_id`;
      }
      const managerMeta = await readMeta(join(agentsDir, managerId));
      // Skip if manager is archived or missing
      if (!managerMeta || managerMeta.archived) {
        console.log(result.state);
        return "ok";
      }
      const managerSession = managerMeta?.tmux_session as string | undefined;
      if (managerSession) {
        if (!isValidTmuxSession(managerSession)) {
          console.error(`Invalid manager tmux session: ${managerSession}`);
          console.log(result.state);
          return `invalid_manager_session`;
        }
        // Route the manager notification through the manager's per-agent outbox
        // queue, attributed to the watchdog sentinel so it is delivered as
        // `[sent by watchdog]: <message>`. Like the self-nudge above, this lets
        // the manager distinguish a system notification from a human console
        // send. Serializes against any concurrent `ib send` to the manager.
        const managerAgent = buildHookAgent(managerId, repoPath, managerSession, managerMeta);
        const { sendMessage } = await import("../ib-commands");
        const queueGuard = notificationAckGuard(async () => {
          const ack = await readAgentAck(agentDir);
          if (ack?.state !== result.state) return false;
          await ackSuppressed(agentDir, ack.state, ack.by);
          return true;
        });
        // The manager's watchdog holds the notice, and drops it if this agent
        // resumes first (SPEC §8.5.3). So the manager is not running yet:
        // delivery writes its state.
        const { state } = result;
        const child = state === "waiting" || state === "complete"
          ? { id: agentId, repoPath, state, address: agentId, ackHint: true } as const
          : undefined;
        await sendMessage(managerAgent, result.message, { fromAgent: WATCHDOG_SENTINEL, cwd: "/", queueGuard, watchdogNotice: { child } });
      }
    }
  }

  // Print state to stdout
  console.log(result.state);
  return "ok";
}

/**
 * Build a minimal `Agent` for the hook's `sendMessage` calls. Only the fields
 * `sendMessage`/`deliverMessage` read (`id`, `repoPath`, session and queue identity)
 * are populated; the rest are inert defaults.
 */
function buildHookAgent(
  id: string,
  repoPath: string,
  tmuxSession: string,
  meta: { manager?: string; queue_key?: string; model?: string } | null,
): import("../agents").Agent {
  return {
    id,
    repoPath,
    repoName: "",
    repoRegistryName: "",
    meta: {
      id,
      session_id: "",
      tmux_session: tmuxSession,
      queue_key: meta?.queue_key,
      prompt: "",
      manager: meta?.manager ?? null,
      created: "",
      created_epoch: 0,
      worktree: true,
      worker: false,
      model: meta?.model ?? "",
      claude_pid: "",
    } as import("../agents").AgentMeta,
    state: "running",
    age: "",
    archived: false,
    children: [],
  };
}
