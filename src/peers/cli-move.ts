import type { Agent } from "../agents";
import type { IbCommandResult } from "../ib-commands";
import { cleanMachineName } from "../machine-name";
import { resolveRepo, type RepoEntry } from "../registry";
import * as runtimeNames from "../runtime-names";
import type { ResolvedSendTarget } from "../resolve-target";
import {
  checkMoveSource, checkMoveTarget, MOVE_CHECK_HOST_DEADLINE_MS, MOVE_CHECK_INTERRUPTED, MOVE_CHECK_NOT_RUNNING, MOVE_AGENT_INTERRUPTED, MOVE_COMMITS_INTERRUPTED, parseMoveCheckReply,
  isMergeBaseCarriedWarning, type MoveAgentFacts, type MoveCheckDeps, type MoveCheckFindings, type MoveCheckReply, type MoveCheckRequest,
} from "./move-check";
import { parseCarriedCommits, type MoveCommitsRequest } from "./move-bundle";
import { parseImportedAgent, type MoveAgentRequest } from "./move-agent";
import { incomingCommitsRef } from "./move-commits";
import { remoteLifecycleDenial } from "./remote-start-caller";
import { cleanPeerName, type Peer } from "./store";

/**
 * `ib move <agent> <machine> --check` (SPEC §20.4 "Moving agents"): can the
 * agent move between this machine and a paired one, in either direction?
 * One end must be this machine. The machine that has the agent checks the
 * agent; the machine that would receive it checks that it can. This machine
 * runs its own half and asks the paired machine for the other half through
 * its `ib watch`. `--commits` then carries the agent's commits to the other
 * machine as a git bundle (SPEC §20.4 "Carrying commits"). Without a flag the
 * agent itself moves: retired where it is, its archive and commits carried,
 * and rehired on the other machine.
 */

export const MOVE_USAGE = "Usage: ib move <agent> <machine> [--check | --commits]";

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
  /** Carry the agent's commits through this machine's `ib watch` (`handoffMoveCommits`): its stdout is the carried commits as JSON. */
  carry(peer: string, machine: string, request: MoveCommitsRequest, signal: AbortSignal): Promise<IbCommandResult>;
  /** Move the agent through this machine's `ib watch` (`handoffMoveAgent`): its stdout is what the move reports, as JSON. */
  move(peer: string, machine: string, request: MoveAgentRequest, signal: AbortSignal): Promise<IbCommandResult>;
}

type Machine = { name: string; peer?: string };

const fail = (stderr: string): IbCommandResult => ({ ok: false, exitCode: 1, stdout: "", stderr });
/** Ctrl-C. A check changes nothing on either machine, so there is no outcome to be unsure of. */
const cancelled = (): IbCommandResult => ({ ok: false, exitCode: 130, stdout: "", stderr: "Move check cancelled" });

export function parseMoveArgs(args: string[]): { agent: string; machine: string; check: boolean; commits: boolean } | { error: string } {
  // After `--`, every word is an operand: a machine whose clean name starts with `-`.
  const end = args.indexOf("--");
  const options = end < 0 ? args : args.slice(0, end);
  const positional = [...options.filter(arg => !arg.startsWith("-")), ...end < 0 ? [] : args.slice(end + 1)];
  const flags = options.filter(arg => arg.startsWith("-"));
  const unknown = flags.filter(flag => flag !== "--check" && flag !== "--commits");
  if (unknown.length) return { error: `Unknown option: ${unknown[0]}\n${MOVE_USAGE}` };
  // --check promises nothing changes; --commits writes. One or the other.
  if (flags.includes("--check") && flags.includes("--commits")) return { error: `--check and --commits do not go together\n${MOVE_USAGE}` };
  if (positional.length !== 2) return { error: MOVE_USAGE };
  return { agent: positional[0]!, machine: positional[1]!, check: flags.includes("--check"), commits: flags.includes("--commits") };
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

/**
 * A failed handoff that is this machine's own `ib watch`'s failure, not the
 * paired machine's, as the message that ends the command unattributed; null
 * for any other. An ib watch started before move checks existed refuses a
 * request it does not know.
 */
function ownWatchFailure(stderr: string): string | null {
  if (stderr === "Invalid peer-outbox request") return MOVE_CHECK_OLD_WATCH;
  if (stderr === "Watcher shutting down" || stderr === "Endpoint stopped") return MOVE_CHECK_INTERRUPTED;
  return LOCAL_HANDOFF_FAILURES.has(stderr) ? stderr : null;
}

/** The paired machine's half, parsed again: the CLI does not trust its own ib watch's output blindly. */
async function remoteHalf<R extends MoveCheckRequest>(deps: MoveCliDeps, machine: Required<Machine>, request: R, signal: AbortSignal): Promise<MoveCheckReply<R["role"]> | string> {
  const result = await deps.handoff(machine.peer, machine.name, request, signal);
  const own = result.ok ? null : ownWatchFailure(result.stderr);
  if (own) throw new Error(own);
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
/** This machine's ib watch is too old to carry commits. */
export const MOVE_COMMITS_OLD_WATCH = "This machine's ib watch predates carrying commits: restart ib watch here";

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
  // Once a carry is handed to ib watch, Ctrl-C cannot say whether it landed.
  const carrying: CarryState = {};
  const stopped = (): IbCommandResult => carrying.started ? carryCancelled(carrying.started) : cancelled();
  try {
    const mode = parsed.commits ? "commits" : parsed.check ? "check" : "move";
    const result = await untilAborted(check(parsed, deps, signal, localDeadlineMs, mode, carrying), signal, cancelGraceMs);
    // A carry handed over reports its own outcome, Ctrl-C or not.
    return signal.aborted && !carrying.started ? stopped() : result;
  } catch (err) {
    if (signal.aborted) return stopped();
    return fail(err instanceof Error ? err.message : String(err));
  }
}

/**
 * The carry or move this run handed to ib watch, if any: the agent, the
 * machines, and the check's findings, which follow any outcome, a cancelled
 * one included.
 */
type CarryState = { started?: { kind: "carry" | "move"; id: string; from: string; to: string; notes: string[] } };

const carryCancelled = ({ kind, id, from, to, notes }: NonNullable<CarryState["started"]>): IbCommandResult => ({
  ok: false, exitCode: 130, stdout: "",
  stderr: [kind === "move"
    ? `Move cancelled: ${id} may have landed on ${to} (or still be landing there), and is paused on ${from}. Check ${to} ` +
      `(ib list on ${to}): if it is there, ib retire ${id} on ${from}; if not, ib resume ${id} on ${from} starts it, or move it again`
    : `Carry cancelled: ${to} may already have the commits of ${id} (check ${incomingCommitsRef(id)} there)`, ...notes].join("\n"),
});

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

/**
 * `--commits`: with the check's two halves done, carry the agent's commits
 * from the shared commit the receiving half named. Only a missing shared
 * commit stops it; the move's other problems do not concern its commits, and
 * are listed after the result.
 */
async function carryCommits(deps: MoveCliDeps, signal: AbortSignal, carrying: CarryState, id: string, from: Machine, to: Machine,
  facts: MoveAgentFacts, shared: string | null | undefined, halves: { machine: string; findings: MoveCheckFindings }[],
  targetChecked: boolean): Promise<IbCommandResult> {
  const problems = halves.flatMap(({ machine, findings }) => findings.problems.map(text => `  ${machine}: ${text}`));
  // The check's warnings (a shallow clone that a carry can need deepened, a
  // merge base carried along) follow the carry's result, failed or not.
  const warnings = halves.flatMap(({ machine, findings }) => findings.warnings.map(text => `Warning: ${machine}: ${text}`));
  const refused = [...problems.length ? ["The move itself would still be refused:", ...problems] : [], ...warnings];
  // Why the carry stops comes first; the move's other problems follow it.
  const cannot = (reason: string) => fail([`The commits of ${id} cannot be carried from ${from.name} to ${to.name}: ${reason}`, ...refused].join("\n"));
  // A receiving half from an ib before bundles names no shared commit at
  // all; so does this machine's ib watch from before them, which rebuilds the reply.
  // A receiving half that failed (a disconnect, a timeout) named nothing; its reason is among the problems.
  if (!targetChecked) return cannot(`${to.name} did not finish its half of the check`);
  const oldIb = (machine: string) =>
    fail([`${machine} runs an ib without move bundles, or this machine's ib watch predates them: update ib there, or restart ib watch here`, ...refused].join("\n"));
  if (shared === undefined) return oldIb(to.name);
  // The agent's machine (or this machine's ib watch, relaying it) sent no history sample: the same, on that side.
  if (facts.history === undefined) return oldIb(from.name);
  // Its reason (none of the agent's recent history there) is among the move's problems.
  if (shared === null) return cannot(`${to.name} named no commit to start a bundle from`);
  // Only a commit the agent's machine offered: the merge base or its sample.
  if (shared !== facts.base && !facts.history.includes(shared)) return cannot(`${to.name} named a commit the agent's history was not sampled at`);
  const other = (from.peer ? from : to) as Required<Machine>;
  carrying.started = { kind: "carry", id, from: from.name, to: to.name, notes: refused };
  const result = await deps.carry(other.peer, other.name, { direction: from.peer ? "pull" : "push", repo: facts.repo, id, shared }, signal);
  if (!result.ok) {
    // Ctrl-C before the request was taken is a carry that never started;
    // after it, with no result (exit 130), the outcome is open; a failure
    // that came back is the outcome.
    if (signal.aborted && result.exitCode === 130) {
      return result.stderr === "cancelled before sending"
        ? { ok: false, exitCode: 130, stdout: "", stderr: ["Carry cancelled before it started", ...refused].join("\n") }
        : carryCancelled(carrying.started);
    }
    const own = carryWatchFailure(result.stderr);
    return fail([own ?? `Could not carry the commits of ${id} from ${from.name} to ${to.name}: ${result.stderr || result.stdout || "no result"}`, ...refused].join("\n"));
  }
  let raw: unknown;
  try { raw = JSON.parse(result.stdout); } catch { raw = null; }
  const carried = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? parseCarriedCommits(raw as Record<string, unknown>, id) : null;
  if (!carried) return fail([`Could not carry the commits of ${id}: malformed result`, ...refused].join("\n"));
  // The receiving machine lacked the merge base: the carry brought it, so the
  // check's warning about it no longer applies, and the result says so instead.
  const broughtBase = carried.ref !== null && facts.base !== null && shared !== facts.base;
  const done = carried.ref === null
    ? `${to.name} already has every commit of ${id} (${carried.head.slice(0, 10)})`
    : `Carried the commits of ${id} from ${from.name} to ${to.name} (${carried.head.slice(0, 10)}${broughtBase ? `, with its merge base ${facts.base!.slice(0, 10)}` : ""}); ${to.name} keeps them as ${carried.ref}`;
  const stillTrue = halves.map(({ machine, findings }) => ({
    machine, findings: { ...findings, warnings: findings.warnings.filter(text => !(broughtBase && isMergeBaseCarriedWarning(text, facts.base!))) },
  }));
  const notes = [...problems.length ? ["The move itself would still be refused:", ...problems] : [],
    ...stillTrue.flatMap(({ machine, findings }) => findings.warnings.map(text => `Warning: ${machine}: ${text}`))];
  return { ok: true, exitCode: 0, stdout: done, stderr: notes.join("\n") };
}

/**
 * The move itself: with both halves of the check passed, hand the move to
 * this machine's ib watch, from the shared commit the receiving half named.
 */
async function moveAgentNow(deps: MoveCliDeps, signal: AbortSignal, carrying: CarryState, id: string, from: Machine, to: Machine,
  facts: MoveAgentFacts, shared: string | null | undefined, halves: { machine: string; findings: MoveCheckFindings }[],
  targetChecked: boolean): Promise<IbCommandResult> {
  const problems = halves.flatMap(({ machine, findings }) => findings.problems.map(text => `  ${machine}: ${text}`));
  if (problems.length || !targetChecked) return report(id, from.name, to.name, halves);
  const oldIb = (machine: string) => fail(`${machine} runs an ib without moves, or this machine's ib watch predates them: update ib there, or restart ib watch here`);
  if (shared === undefined) return oldIb(to.name);
  if (facts.history === undefined) return oldIb(from.name);
  if (shared === null) return fail(`${id} cannot move from ${from.name} to ${to.name}: ${to.name} named no commit to start a bundle from`);
  if (shared !== facts.base && !facts.history.includes(shared)) {
    return fail(`${id} cannot move from ${from.name} to ${to.name}: ${to.name} named a commit the agent's history was not sampled at`);
  }
  // The move carries the merge base when the receiving machine lacks it: that warning is the move's to keep.
  const warnings = halves.flatMap(({ machine, findings }) => findings.warnings
    .filter(text => !(facts.base !== null && shared !== facts.base && isMergeBaseCarriedWarning(text, facts.base)))
    .map(text => `Warning: ${machine}: ${text}`));
  const other = (from.peer ? from : to) as Required<Machine>;
  carrying.started = { kind: "move", id, from: from.name, to: to.name, notes: warnings };
  const result = await deps.move(other.peer, other.name, { direction: from.peer ? "pull" : "push", repo: facts.repo, id, shared }, signal);
  if (!result.ok) {
    if (signal.aborted && result.exitCode === 130) {
      return result.stderr === "cancelled before sending"
        ? { ok: false, exitCode: 130, stdout: "", stderr: ["Move cancelled before it started", ...warnings].join("\n") }
        : carryCancelled(carrying.started);
    }
    const own = moveWatchFailure(result.stderr);
    return fail([own ?? `Could not move ${id} from ${from.name} to ${to.name}: ${result.stderr || result.stdout || "no result"}`, ...warnings].join("\n"));
  }
  let raw: unknown;
  try { raw = JSON.parse(result.stdout); } catch { raw = null; }
  const moved = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? parseImportedAgent(raw as Record<string, unknown>) : null;
  if (!moved) return fail([`Moved ${id}, but its result was malformed: check ${to.name} for it`, ...warnings].join("\n"));
  const done = moved.resumed ? `Moved ${id} from ${from.name} to ${to.name}`
    : moved.paused ? `Moved ${id} from ${from.name} to ${to.name}, paused as it was: ib resume ${id} on ${to.name} starts it`
    : `Moved ${id} from ${from.name} to ${to.name}, but it is stopped on ${to.name}: ${moved.stopped ?? `ib resume ${id} there starts it`}`;
  return { ok: true, exitCode: 0, stdout: done, stderr: [...warnings, ...moved.warnings.map(line => `Warning: ${to.name}: ${line}`)].join("\n") };
}

/** {@link ownWatchFailure} for a move, whose stopped or too-old ib watch reads as the move's. */
function moveWatchFailure(stderr: string): string | null {
  if (stderr === "Invalid peer-outbox request") return "This machine's ib watch predates moving agents: restart ib watch here";
  if (stderr === "Watcher shutting down" || stderr === "Endpoint stopped" || stderr === MOVE_AGENT_INTERRUPTED) return MOVE_AGENT_INTERRUPTED;
  return ownWatchFailure(stderr);
}

/** {@link ownWatchFailure} for a carry, whose stopped or too-old ib watch reads as the carry's. */
function carryWatchFailure(stderr: string): string | null {
  if (stderr === "Invalid peer-outbox request") return MOVE_COMMITS_OLD_WATCH;
  if (stderr === "Watcher shutting down" || stderr === "Endpoint stopped" || stderr === MOVE_COMMITS_INTERRUPTED) return MOVE_COMMITS_INTERRUPTED;
  return ownWatchFailure(stderr);
}

async function check(parsed: { agent: string; machine: string }, deps: MoveCliDeps, signal: AbortSignal, localDeadlineMs: number,
  mode: "check" | "commits" | "move" = "check", carrying: CarryState = {}): Promise<IbCommandResult> {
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
    let shared: string | null | undefined = null;
    let targetChecked = false;
    if (source.agent) {
      const target = await remoteHalf(deps, to as Required<Machine>, { role: "target", agent: source.agent }, signal);
      halves.push({ machine: to.name, findings: typeof target === "string" ? halfFailure(target) : target });
      if (typeof target !== "string") { shared = target.shared; targetChecked = true; }
    }
    if (signal.aborted) return cancelled();
    if (mode === "commits" && source.agent) return carryCommits(deps, signal, carrying, id, from, to, source.agent, shared, halves, targetChecked);
    if (mode === "move" && source.agent) return moveAgentNow(deps, signal, carrying, id, from, to, source.agent, shared, halves, targetChecked);
    return report(id, from.name, to.name, halves);
  }
  // The paired machine has the agent; this machine would receive it.
  const source = await remoteHalf(deps, from as Required<Machine>, { role: "source", ...remoteTarget! }, signal);
  if (signal.aborted) return cancelled();
  if (typeof source === "string") return report(id, from.name, to.name, [{ machine: from.name, findings: halfFailure(source) }]);
  const halves = [{ machine: from.name, findings: source as MoveCheckFindings }];
  let shared: string | null | undefined = null;
  let targetChecked = false;
  if (source.agent) {
    const facts = source.agent;
    const target = await localHalf(stopping => checkMoveTarget(facts, checkDeps, stopping), signal, localDeadlineMs);
    halves.push({ machine: to.name, findings: typeof target === "string" ? halfFailure(target) : target });
    if (typeof target !== "string") { shared = target.shared; targetChecked = true; }
  }
  if (signal.aborted) return cancelled();
  if (mode === "commits" && source.agent) return carryCommits(deps, signal, carrying, id, from, to, source.agent, shared, halves, targetChecked);
  if (mode === "move" && source.agent) return moveAgentNow(deps, signal, carrying, id, from, to, source.agent, shared, halves, targetChecked);
  return report(id, from.name, to.name, halves);
}

/** This machine's dependencies, loaded on use so `ib move` alone pays for them. */
export async function localMoveCliDeps(): Promise<MoveCliDeps> {
  const [{ readMachineName }, { readPeers }, { listRepos }, { resolveAgentTarget }, { localMoveCheckDeps }, { handoffMoveCheck, handoffMoveCommits, handoffMoveAgent },
    { lifecycleCliCaller }, { hasLivePeerWatcher }] =
    await Promise.all([import("../machine-name"), import("./store"), import("../registry"), import("../resolve-target"),
      import("./move-check"), import("./peer-outbox"), import("./cli-lifecycle"), import("./endpoint-lock")]);
  return {
    denial: () => lifecycleCliCaller.denial(),
    readMachineName, readPeers, hasWatcher: hasLivePeerWatcher, listRepos,
    resolve: (address, repos) => resolveAgentTarget(address, repos, process.cwd(), "lifecycle"),
    checkDeps: localMoveCheckDeps,
    handoff: handoffMoveCheck,
    carry: handoffMoveCommits,
    move: handoffMoveAgent,
  };
}
