import type { Agent } from "../agents";
import type { IbCommandResult } from "../ib-commands";
import { cleanMachineName } from "../machine-name";
import { resolveRepo, type RepoEntry } from "../registry";
import * as runtimeNames from "../runtime-names";
import type { ResolvedSendTarget } from "../resolve-target";
import {
  checkMoveSource, checkMoveTarget, MOVE_CHECK_HOST_DEADLINE_MS, MOVE_CHECK_INTERRUPTED, MOVE_CHECK_NOT_RUNNING, parseMoveCheckReply,
  type MoveCheckDeps, type MoveCheckFindings, type MoveCheckReply, type MoveCheckRequest,
} from "./move-check";
import { remoteLifecycleDenial } from "./remote-start-caller";
import { cleanPeerName, type Peer } from "./store";

/**
 * `ib move <agent> <machine> --check` (SPEC §20.4 "Moving agents"): can the
 * agent move between this machine and a paired one, in either direction?
 * One end must be this machine. The machine that has the agent checks the
 * agent; the machine that would receive it checks that it can. This machine
 * runs its own half and asks the paired machine for the other half through
 * its `ib watch`. Only the check exists so far: without `--check` the command
 * refuses, and nothing is moved.
 */

export const MOVE_USAGE = "Usage: ib move <agent> <machine> --check";

export interface MoveCliDeps {
  /** The remote lifecycle commands' caller decision: a human outside tmux. Null allows. */
  denial(): Promise<string | null>;
  readMachineName(): Promise<string>;
  readPeers(): Promise<Peer[]>;
  /** Whether an `ib watch` here holds the peer endpoint (`hasLivePeerWatcher`). */
  hasWatcher(): Promise<boolean>;
  listRepos(): Promise<RepoEntry[]>;
  /** The address as `ib retire` resolves it, a remote agent included (`resolveAgentTarget`'s "lifecycle"). */
  resolve(address: string, repos: RepoEntry[]): Promise<ResolvedSendTarget & { error?: string }>;
  checkDeps(): Promise<MoveCheckDeps>;
  /** The paired machine's half, through this machine's `ib watch` (`handoffMoveCheck`): its stdout is the reply as JSON. */
  handoff(peer: string, machine: string, request: MoveCheckRequest, signal: AbortSignal): Promise<IbCommandResult>;
}

type Machine = { name: string; peer?: string };

const fail = (stderr: string): IbCommandResult => ({ ok: false, exitCode: 1, stdout: "", stderr });
/** Ctrl-C. A check changes nothing on either machine, so there is no outcome to be unsure of. */
const cancelled = (): IbCommandResult => ({ ok: false, exitCode: 130, stdout: "", stderr: "Move check cancelled" });

export function parseMoveArgs(args: string[]): { agent: string; machine: string; check: boolean } | { error: string } {
  // After `--`, every word is an operand: a machine whose clean name starts with `-`.
  const end = args.indexOf("--");
  const options = end < 0 ? args : args.slice(0, end);
  const positional = [...options.filter(arg => !arg.startsWith("-")), ...end < 0 ? [] : args.slice(end + 1)];
  const flags = options.filter(arg => arg.startsWith("-"));
  const unknown = flags.filter(flag => flag !== "--check");
  if (unknown.length) return { error: `Unknown option: ${unknown[0]}\n${MOVE_USAGE}` };
  if (positional.length !== 2) return { error: MOVE_USAGE };
  return { agent: positional[0]!, machine: positional[1]!, check: flags.includes("--check") };
}

/** The destination: this machine or exactly one paired machine, by clean name. */
function destination(raw: string, local: string, peers: Peer[]): Machine | string {
  const name = cleanMachineName(raw);
  const matches = name ? peers.filter(peer => cleanPeerName(peer) === name) : [];
  // A peer that shares this machine's clean name could be either end.
  if (name && name === local) return matches.length ? `Ambiguous machine: ${raw}` : { name: local };
  if (matches.length > 1) return `Ambiguous machine: ${raw}`;
  if (!matches.length) return `Unknown machine: ${raw}`;
  return { name: cleanPeerName(matches[0]!), peer: matches[0]!.id };
}

/** The paired machine's half, parsed again: the CLI does not trust its own ib watch's output blindly. */
async function remoteHalf<R extends MoveCheckRequest>(deps: MoveCliDeps, machine: Required<Machine>, request: R, signal: AbortSignal): Promise<MoveCheckReply<R["role"]> | string> {
  const result = await deps.handoff(machine.peer, machine.name, request, signal);
  // An ib watch started before move checks existed refuses the request it does
  // not know. That watch, and the failures below, are this machine's, not the
  // paired machine's problem: they end the check unattributed.
  if (!result.ok && result.stderr === "Invalid peer-outbox request") throw new Error(MOVE_CHECK_OLD_WATCH);
  if (!result.ok && (result.stderr === "Watcher shutting down" || result.stderr === "Endpoint stopped")) throw new Error(MOVE_CHECK_INTERRUPTED);
  if (!result.ok && LOCAL_HANDOFF_FAILURES.has(result.stderr)) throw new Error(result.stderr);
  if (!result.ok) return result.stderr || result.stdout || "Move check failed";
  let raw: unknown;
  try { raw = JSON.parse(result.stdout); } catch { return "Malformed move-check result"; }
  const reply = typeof raw === "object" && raw !== null && !Array.isArray(raw)
    ? parseMoveCheckReply(raw as Record<string, unknown>, request) : null;
  return reply ?? "Malformed move-check result";
}

function report(id: string, from: string, to: string, halves: { machine: string; findings: MoveCheckFindings }[]): IbCommandResult {
  const problems = halves.flatMap(({ machine, findings }) => findings.problems.map(text => `  ${machine}: ${text}`));
  const warnings = halves.flatMap(({ machine, findings }) => findings.warnings.map(text => `Warning: ${machine}: ${text}`));
  if (!problems.length) {
    return { ok: true, exitCode: 0, stdout: `${id} can move from ${from} to ${to}`, stderr: warnings.join("\n") };
  }
  return fail([`${id} cannot move from ${from} to ${to}:`, ...problems, ...warnings].join("\n"));
}

const halfFailure = (reason: string): MoveCheckFindings => ({ problems: [reason], warnings: [] });

/** Handoff failures of this machine's own ib watch, as the peer outbox reports them. */
const LOCAL_HANDOFF_FAILURES = new Set([MOVE_CHECK_NOT_RUNNING, MOVE_CHECK_INTERRUPTED, "ib watch did not take the request within 10 s"]);

/** This machine's ib watch is too old to hand a move check to the paired machine. */
export const MOVE_CHECK_OLD_WATCH = "This machine's ib watch predates move checks: restart ib watch here";

/**
 * The id of a local address (`<agent>`, `@<repo>/<agent>` or
 * `<machine>/<repo>/<agent>`) whose agent directory is there in a repo it
 * names, when the lookup did not find the agent: its record could not be read.
 */
async function unreadableLocalAgent(address: string, repos: RepoEntry[], checkDeps: MoveCheckDeps): Promise<string | null> {
  const parts = address.split("/");
  const id = parts.at(-1)!;
  // The repos the resolver searched, by its rule for each form: `@<repo>`
  // through resolveRepo, `<machine>/<repo>` by registry name ignoring case.
  let scope = repos;
  if (address.startsWith("@")) {
    const resolved = resolveRepo(parts[0]!.slice(1), repos, process.cwd());
    scope = resolved.ok ? [resolved.repo] : [];
  } else if (parts.length === 3) {
    scope = repos.filter(entry => entry.name.toLowerCase() === parts[1]!.toLowerCase());
  }
  for (const entry of scope) {
    // An exact entry only: a lookup on a case-insensitive volume would take a typo for the agent.
    if (await checkDeps.hasEntry(runtimeNames.agentsDir(entry.path), id)) return id;
  }
  return null;
}

/** How long Ctrl-C waits for the check to wind down before the CLI gives up on it. */
export const MOVE_CANCEL_GRACE_MS = 2_000;

/**
 * `work`, or a rejection once `signal` aborts and `work` has had `graceMs` to
 * finish. The checks stop their git and tmux on the signal themselves, and
 * the peer-outbox handoff withdraws its request or marks it cancelled; the
 * grace lets that happen, and keeps a stuck file read from holding Ctrl-C
 * for longer.
 */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal, graceMs: number): Promise<T> {
  work.catch(() => {});
  return new Promise((resolve, reject) => {
    const abort = () => {
      const timer = setTimeout(() => reject(signal.reason), graceMs);
      void work.then(() => {}, () => {}).finally(() => { clearTimeout(timer); reject(signal.reason); });
    };
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export async function runMove(args: string[], deps: MoveCliDeps, signal: AbortSignal = new AbortController().signal,
  cancelGraceMs = MOVE_CANCEL_GRACE_MS, localDeadlineMs = MOVE_CHECK_HOST_DEADLINE_MS): Promise<IbCommandResult> {
  const parsed = parseMoveArgs(args);
  if ("error" in parsed) return fail(parsed.error);
  if (!parsed.check) {
    return fail(`ib move only checks a move so far: add --check to see whether ${parsed.agent} can move to ${parsed.machine}`);
  }
  try {
    const result = await untilAborted(check(parsed, deps, signal, localDeadlineMs), signal, cancelGraceMs);
    return signal.aborted ? cancelled() : result;
  } catch (err) {
    if (signal.aborted) return cancelled();
    return fail(err instanceof Error ? err.message : String(err));
  }
}

/**
 * This machine's half under the receiver's own deadline, so a stuck git or
 * tmux (a wedged tmux server) ends as that half's problem instead of a CLI
 * that waits until Ctrl-C. Ctrl-C still rejects.
 */
async function localHalf<T>(run: (signal: AbortSignal) => Promise<T>, signal: AbortSignal, deadlineMs: number): Promise<T | string> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new Error(`Move check took longer than ${deadlineMs / 1000} s`)), deadlineMs);
  const stopping = AbortSignal.any([signal, deadline.signal]);
  try {
    return await untilAborted(run(stopping), stopping, 0);
  } catch (err) {
    if (!signal.aborted && deadline.signal.aborted) return (deadline.signal.reason as Error).message;
    throw err;
  } finally { clearTimeout(timer); }
}

async function check(parsed: { agent: string; machine: string }, deps: MoveCliDeps, signal: AbortSignal, localDeadlineMs: number): Promise<IbCommandResult> {
  const denial = await deps.denial();
  if (denial !== null) return fail(remoteLifecycleDenial(denial, "move"));
  const [local, peers, repos] = await Promise.all([deps.readMachineName(), deps.readPeers(), deps.listRepos()]);
  const to = destination(parsed.machine, local, peers);
  if (typeof to === "string") return fail(to);
  // A paired machine named in the address is resolved from the agents it
  // last reported, which a stopped ib watch or a lost link leaves without
  // it. Say which of those it is, not that the machine is unknown.
  // `@<repo>/<agent>` names a repo here, not a machine (as for `ib retire`).
  const named = parsed.agent.includes("/") && !parsed.agent.startsWith("@") ? cleanMachineName(parsed.agent.split("/")[0]!) : local;
  const pairedSource = named === local ? [] : peers.filter(peer => named && cleanPeerName(peer) === named);
  if (named !== local) {
    if (pairedSource.length > 1) return fail(`Ambiguous machine: ${parsed.agent.split("/")[0]}`);
    if (!pairedSource.length) return fail(`Unknown machine: ${parsed.agent.split("/")[0]}`);
    if (!await deps.hasWatcher()) return fail(MOVE_CHECK_NOT_RUNNING);
  }
  const resolved = await deps.resolve(parsed.agent, repos);
  if (named !== local && !resolved.agent && !resolved.remote && resolved.error?.startsWith("Unknown machine")) {
    return fail(`${cleanPeerName(pairedSource[0]!)} is disconnected`);
  }
  const agent: Agent | null = resolved.agent;
  let from: Machine;
  let remoteTarget: { repo: string; id: string } | undefined;
  if (agent) {
    from = { name: local };
  } else if (resolved.remote?.target.kind === "agent" && resolved.remote.target.repo) {
    const peer = peers.find(entry => entry.id === resolved.remote!.peer);
    if (!peer) return fail(`Unknown machine: ${parsed.agent.split("/")[0]}`);
    from = { name: cleanPeerName(peer), peer: peer.id };
    remoteTarget = { repo: resolved.remote.target.repo, id: resolved.remote.target.agent };
  } else {
    const error = resolved.error ?? `Agent not found: ${parsed.agent}`;
    if (named === local && error.startsWith("Agent not found")) {
      // An agent whose record cannot be read is skipped by the lookup; it is not an absent one.
      const unreadable = await unreadableLocalAgent(parsed.agent, repos, await deps.checkDeps());
      if (unreadable) return fail(`The metadata of ${unreadable} could not be read`);
    }
    return fail(error === "remote agents are read-only"
      ? `${parsed.agent} is on another machine: name it as <machine>/${parsed.agent}` : error);
  }
  const id = agent?.id ?? remoteTarget!.id;
  if (from.name === to.name) return fail(`${id} is already on ${to.name}`);
  if (from.peer && to.peer) return fail(`One end of a move must be this machine (${local})`);

  // Either way the paired machine's half goes through this machine's ib watch.
  if (!await deps.hasWatcher()) return fail(MOVE_CHECK_NOT_RUNNING);
  const checkDeps = await deps.checkDeps();
  if (agent) {
    // This machine has the agent; the paired machine would receive it.
    const source = await localHalf(stopping => checkMoveSource(agent, checkDeps, stopping), signal, localDeadlineMs);
    if (signal.aborted) return cancelled();
    if (typeof source === "string") return report(id, from.name, to.name, [{ machine: from.name, findings: halfFailure(source) }]);
    const halves = [{ machine: from.name, findings: source as MoveCheckFindings }];
    if (source.agent) {
      const target = await remoteHalf(deps, to as Required<Machine>, { role: "target", agent: source.agent }, signal);
      halves.push({ machine: to.name, findings: typeof target === "string" ? halfFailure(target) : target });
    }
    if (signal.aborted) return cancelled();
    return report(id, from.name, to.name, halves);
  }
  // The paired machine has the agent; this machine would receive it.
  const source = await remoteHalf(deps, from as Required<Machine>, { role: "source", ...remoteTarget! }, signal);
  if (signal.aborted) return cancelled();
  if (typeof source === "string") return report(id, from.name, to.name, [{ machine: from.name, findings: halfFailure(source) }]);
  const halves = [{ machine: from.name, findings: source as MoveCheckFindings }];
  if (source.agent) {
    const facts = source.agent;
    const target = await localHalf(stopping => checkMoveTarget(facts, checkDeps, stopping), signal, localDeadlineMs);
    halves.push({ machine: to.name, findings: typeof target === "string" ? halfFailure(target) : target });
  }
  if (signal.aborted) return cancelled();
  return report(id, from.name, to.name, halves);
}

/** This machine's dependencies, loaded on use so `ib move` alone pays for them. */
export async function localMoveCliDeps(): Promise<MoveCliDeps> {
  const [{ readMachineName }, { readPeers }, { listRepos }, { resolveAgentTarget }, { localMoveCheckDeps }, { handoffMoveCheck }, { lifecycleCliCaller },
    { hasLivePeerWatcher }] =
    await Promise.all([import("../machine-name"), import("./store"), import("../registry"), import("../resolve-target"),
      import("./move-check"), import("./peer-outbox"), import("./cli-lifecycle"), import("./endpoint-lock")]);
  return {
    denial: () => lifecycleCliCaller.denial(),
    readMachineName, readPeers, hasWatcher: hasLivePeerWatcher, listRepos,
    resolve: (address, repos) => resolveAgentTarget(address, repos, process.cwd(), "lifecycle"),
    checkDeps: localMoveCheckDeps,
    handoff: handoffMoveCheck,
  };
}
