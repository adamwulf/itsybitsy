import { mkdir, mkdtemp, open, readdir, rm, stat, type FileHandle } from "fs/promises";
import { join } from "path";
import { metadataCli } from "../agent-cli";
import type { Agent } from "../agents";
import { isStoredRepoName, type RepoEntry } from "../registry";
import * as runtimeNames from "../runtime-names";
import { isValidAgentId } from "../validation";
import {
  bundleTooLarge, createAgentBundle, hasCommit, incomingCommitsRef, keepIncomingRef, MAX_MOVE_BUNDLE_BYTES, OBJECT_ID, storeAgentBundle,
  type ImportOptions, type RunCommand,
} from "./move-commits";
import { hashFile } from "./attachment-manifest";
import { requireSendFin, streamFileBody, type FileBodyOptions } from "./send-frame";

/**
 * Carrying an agent's commits to a paired machine as a git bundle over the
 * trusted link (SPEC §20.4 "Carrying commits"), in either direction: `move-bundle`
 * pushes a bundle from the machine that has the agent, and `move-bundle-fetch`
 * pulls one from it. The receiving machine stores the bundle's objects and
 * keeps its head under a hidden ref, `refs/itsybitsy/incoming/<id>`, until a
 * move places it.
 */

export const MOVE_BUNDLE_OP = "move-bundle";
/**
 * What a push receiver writes on its reply stream while the body arrives, at
 * most every {@link MOVE_BUNDLE_PROGRESS_INTERVAL_MS}: a space, JSON
 * whitespace before the reply. On a slow link the last stream window can
 * take longer than the sender's 60 s wait after FIN to arrive; each marker
 * starts that wait again.
 */
export const MOVE_BUNDLE_PROGRESS_BYTE = 0x20;
export const MOVE_BUNDLE_PROGRESS_INTERVAL_MS = 10_000;
export const MOVE_BUNDLE_FETCH_OP = "move-bundle-fetch";
const MAX_ID_CHARS = 255;

export interface MoveBundleDeps {
  listRepos(): Promise<RepoEntry[]>;
  /** One registered repo's agent `id`, as `ib retire` would find it. */
  resolveAgent(id: string, repo: RepoEntry): Promise<{ agent: Agent | null }>;
  run: RunCommand;
}

/**
 * The frame header of a pushed bundle: its body follows, `size` bytes with
 * this SHA-256, holding the agent's commits after `shared`, which the
 * receiving machine named and checks the head follows from.
 */
export interface MoveBundleHeader { op: typeof MOVE_BUNDLE_OP; repo: string; id: string; shared: string; size: number; sha256: string }

/** What to bundle: agent `id` of registered repo `repo`, with every commit after `shared`. */
export interface MoveBundleRequest { repo: string; id: string; shared: string }

/** What a carry left on the receiving machine: the branch head, kept under `ref`; `ref` null when it already had every commit. */
export interface CarriedCommits { head: string; ref: string | null }

const isAgentId = (value: unknown): value is string => typeof value === "string" && value.length <= MAX_ID_CHARS && isValidAgentId(value);
const isRepoName = (value: unknown): value is string => isStoredRepoName(value) && !value.includes("\0");
const isCommit = (value: unknown): value is string => typeof value === "string" && OBJECT_ID.test(value);

/** A pushed bundle's header, every field checked before any body is read. */
export function parseMoveBundleHeader(value: unknown): MoveBundleHeader {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Malformed move-bundle header");
  const { op, repo, id, shared, size, sha256 } = value as Record<string, unknown>;
  if (op !== MOVE_BUNDLE_OP || !isRepoName(repo) || !isAgentId(id) || !isCommit(shared) || typeof size !== "number" || !Number.isSafeInteger(size) ||
      size < 1 || size > MAX_MOVE_BUNDLE_BYTES || typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error("Malformed move-bundle header");
  }
  return { op, repo, id, shared, size, sha256 };
}

/** What a `move-bundle-fetch` request, or the CLI's handoff, asks to bundle. */
export function parseMoveBundleRequest(raw: Record<string, unknown>): MoveBundleRequest {
  const { repo, id, shared } = raw;
  if (!isRepoName(repo)) throw new Error("Invalid repo registry name");
  if (!isAgentId(id)) throw new Error("Invalid agent id");
  if (!isCommit(shared)) throw new Error("Invalid shared commit");
  return { repo, id, shared };
}

/** A carry's result for agent `id`, as a reply or the handoff's output gives it; null when malformed. */
export function parseCarriedCommits(raw: Record<string, unknown>, id: string): CarriedCommits | null {
  const { head, ref } = raw;
  if (!isCommit(head) || (ref !== null && ref !== incomingCommitsRef(id))) return null;
  return { head, ref };
}

/**
 * How long one silent git phase of a carry may take: building a bundle, or
 * storing one. Under the requester's 60 s wait for progress, so a slow phase
 * ends as its own failure, and frees the bundle slot, before that wait does.
 */
export const MOVE_BUNDLE_PHASE_DEADLINE_MS = 45_000;

type Timer = (ms: number, callback: () => void) => () => void;
const defaultTimer: Timer = (ms, callback) => {
  const timer = setTimeout(callback, ms);
  return () => clearTimeout(timer);
};

/**
 * `work` under {@link MOVE_BUNDLE_PHASE_DEADLINE_MS}: past it, its git is
 * stopped and it fails as `what` taking too long, even while a wait that
 * cannot be stopped (a stalled file read) still holds it. A value it returns
 * after that goes to `discard`. When `signal` stops it first, it fails with
 * that signal's reason (ib watch shutting down), not as the git it stopped.
 */
export async function withinPhaseDeadline<T>(what: string, work: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal,
  setTimer: Timer = defaultTimer, discard?: (late: T) => void): Promise<T> {
  const deadline = new AbortController();
  const stop = setTimer(MOVE_BUNDLE_PHASE_DEADLINE_MS,
    () => deadline.abort(new Error(`${what} took longer than ${MOVE_BUNDLE_PHASE_DEADLINE_MS / 1000} s`)));
  const stopping = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  const stopped = new Promise<never>((_, reject) => {
    if (stopping.aborted) reject(stopping.reason);
    else stopping.addEventListener("abort", () => reject(stopping.reason), { once: true });
  });
  stopped.catch(() => {});
  const running = work(stopping);
  running.then(value => { if (stopping.aborted) discard?.(value); }, () => {});
  try {
    return await Promise.race([running, stopped]);
  } catch (err) {
    if (signal?.aborted) throw signal.reason;
    if (deadline.signal.aborted) throw deadline.signal.reason;
    throw err;
  } finally { stop(); }
}

/**
 * The one repo registered under registry name `name` here, ignoring case,
 * which must still be a repo of its own at its registered path: one that is
 * gone is neither recreated by the scratch folder nor taken for a repo that
 * encloses its path.
 */
export async function registeredRepo(deps: Pick<MoveBundleDeps, "listRepos" | "run">, name: string, signal?: AbortSignal): Promise<RepoEntry> {
  const matching = (await deps.listRepos()).filter(repo => repo.name.toLowerCase() === name.toLowerCase());
  if (matching.length !== 1) throw new Error("Repo is not uniquely registered on this machine");
  const repo = matching[0]!;
  const top = await deps.run(["git", "-C", repo.path, "rev-parse", "--show-toplevel"], signal);
  const [found, registered] = await Promise.all([
    top.exitCode === 0 ? stat(top.stdout.trim()).catch(() => null) : null, stat(repo.path).catch(() => null)]);
  if (!found || !registered || found.dev !== registered.dev || found.ino !== registered.ino) {
    throw new Error(`Repo ${repo.name} is not at its registered path on this machine`);
  }
  return repo;
}

/** How old a bundle's scratch folder is when only an ib watch that died mid-carry can have left it. */
const STALE_SCRATCH_MS = 60 * 60 * 1000;

/**
 * A fresh scratch folder for one bundle under the repo's runtime folder; the
 * caller removes it. Folders an hour old are removed first.
 */
export async function bundleScratch(repoPath: string): Promise<string> {
  const root = join(runtimeNames.runtimeDir(repoPath), "move-bundles");
  await mkdir(root, { recursive: true, mode: 0o700 });
  for (const name of await readdir(root).catch(() => [])) {
    if (!name.startsWith("bundle-")) continue;
    const dir = join(root, name);
    const info = await stat(dir).catch(() => null);
    if (info && Date.now() - info.mtimeMs > STALE_SCRATCH_MS) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  return mkdtemp(join(root, "bundle-"));
}

/** Write all of `chunk`: a write can be short on a nearly full volume. */
export async function writeWhole(handle: FileHandle, chunk: Uint8Array): Promise<void> {
  for (let at = 0; at < chunk.length;) {
    const { bytesWritten } = await handle.write(chunk, at, chunk.length - at);
    if (bytesWritten <= 0) throw new Error("Could not write the bundle");
    at += bytesWritten;
  }
}

/**
 * A built bundle: `file` (in a scratch folder, named `0`, as the peer link
 * streams a staged body), its size and SHA-256, or no file (and size 0) when
 * the branch adds no commit after the shared one. `cleanup` removes the
 * scratch folder; it does not fail.
 */
export interface BuiltBundle { head: string; file: string | null; size: number; sha256: string | null; dir: string; cleanup(): Promise<void> }

/** Remove a scratch folder. A failure leaves it to the next sweep: it must not turn a carry that happened into one that failed. */
export const removeScratch = (dir: string) => rm(dir, { recursive: true, force: true }).catch(() => {});

/**
 * Bundle agent `id`'s commits after `shared`, on the machine that has the
 * agent, which must be a Claude agent (only those move). Everything from
 * finding the repo to hashing the bundle is one phase, under its deadline.
 */
export function bundleAgentCommits(request: MoveBundleRequest, deps: MoveBundleDeps, signal?: AbortSignal,
  setTimer?: Timer): Promise<BuiltBundle> {
  return withinPhaseDeadline(`Bundling the commits of ${request.id}`, async stopping => {
    const repo = await registeredRepo(deps, request.repo, stopping);
    const { agent } = await deps.resolveAgent(request.id, repo);
    stopping.throwIfAborted();
    if (!agent || agent.id !== request.id) throw new Error(`Agent not found: ${request.id}`);
    // A record being written (a spawn in progress) or repaired says nothing about its CLI.
    if (agent.metadataError) throw new Error(`The metadata of ${agent.id} could not be read`);
    const cli = metadataCli(agent.meta.model);
    if (cli !== "claude") throw new Error(`Only Claude agents can move; ${agent.id} runs ${cli ?? "an unknown CLI"}`);
    const dir = await bundleScratch(repo.path);
    const cleanup = () => removeScratch(dir);
    try {
      const file = join(dir, "0");
      const created = await createAgentBundle(deps.run, repo.path, request.id, request.shared, file, stopping);
      if (created.empty) return { head: created.head, file: null, size: 0, sha256: null, dir, cleanup };
      const { size } = await stat(file);
      if (size > MAX_MOVE_BUNDLE_BYTES) throw new Error(bundleTooLarge(request.id));
      const handle = await open(file, "r");
      let sha256: string;
      try { sha256 = await hashFile({ handle, size }, stopping); } finally { await handle.close(); }
      return { head: created.head, file, size, sha256, dir, cleanup };
    } catch (err) {
      // Not awaited: removing it must not hold the bundle slot, nor hide why the build failed.
      void cleanup();
      throw err;
    }
  }, signal, setTimer, late => void late.cleanup());
}

/**
 * Receive a bundle body into the prepared scratch file, check its size and
 * SHA-256, and hand the file to `use` (then remove it). `body` ends at FIN
 * after it.
 */
export async function receiveBundleFile<T>({ dir, file, handle }: PreparedScratch, size: number, sha256: string, body: Pick<FileBodyStream, "read">,
  options: FileBodyOptions, use: (file: string) => Promise<T>): Promise<T> {
  try {
    let digest: string;
    try { digest = await streamFileBody(body, size, chunk => writeWhole(handle, chunk), options); }
    finally { await handle.close(); }
    if (digest !== sha256) throw new Error("The bundle arrived damaged (SHA-256 mismatch)");
    await requireSendFin(body, options);
    return await use(file);
  } finally {
    // Not awaited: removing it must not hold the bundle slot.
    void removeScratch(dir);
  }
}

/** A registered repo, a fresh scratch folder in it, and the bundle file there, open for writing. */
export interface PreparedScratch { repo: RepoEntry; dir: string; file: string; handle: FileHandle }

/**
 * The registered repo `name`, a fresh scratch folder in it and its bundle
 * file, within the phase deadline, so a stalled volume cannot hold the bundle
 * slot before the transfer starts; what is made after the deadline is removed.
 */
export function prepareScratch(deps: MoveBundleDeps, name: string, id: string, signal?: AbortSignal, setTimer?: Timer): Promise<PreparedScratch> {
  return withinPhaseDeadline(`Preparing for the commits of ${id}`, async stopping => {
    const repo = await registeredRepo(deps, name, stopping);
    const dir = await bundleScratch(repo.path);
    const file = join(dir, "bundle");
    try { return { repo, dir, file, handle: await open(file, "wx", 0o600) }; }
    catch (err) { void removeScratch(dir); throw err; }
  }, signal, setTimer, late => { void late.handle.close().catch(() => {}).finally(() => removeScratch(late.dir)); });
}

/**
 * Store a received bundle under the phase deadline, then, with `allowed`
 * passed once more, keep its head under the hidden ref: the ref update is
 * the carry's commit point. It runs after the store's deadline and is never
 * stopped; its wait is bounded, and a wait that ends (the deadline, a
 * disconnect, a shutdown) while it still runs reports an unknown outcome.
 */
async function storeAndKeep(deps: MoveBundleDeps, repo: RepoEntry, id: string, file: string, options: Omit<ImportOptions, "allowed">,
  allowed: () => Promise<void>, signal?: AbortSignal, setTimer?: Timer, onPhase?: () => unknown): Promise<string> {
  const head = await withinPhaseDeadline(`Storing the commits of ${id}`,
    stopping => storeAgentBundle(deps.run, repo.path, id, file, { ...options, allowed }, stopping), signal, setTimer);
  // The store and the ref update each have their own 45 s, and the requester
  // one wait for them all: the boundary starts that wait again (`onPhase`).
  // It comes before the last check, so nothing (a slow progress write) sits
  // between that check and the update.
  await onPhase?.();
  // The last check has its own deadline: a stalled pairing read must not hold the slot.
  await withinPhaseDeadline(`Checking before keeping the commits of ${id}`, () => allowed(), signal, setTimer);
  signal?.throwIfAborted();
  // The update itself is not stopped once begun (a kill could leave its lock
  // behind), but neither does it hold the slot past the deadline: a hook in
  // the repo's config that hangs leaves the outcome unknown.
  const updating = keepIncomingRef(deps.run, repo.path, id, head);
  let settled = false;
  void updating.then(() => { settled = true; }, () => { settled = true; });
  try {
    await withinPhaseDeadline(`Keeping the commits of ${id}`, () => updating, signal, setTimer);
  } catch (err) {
    if (settled) throw err;
    // The update still runs: whatever ended the wait, the ref may still land.
    const why = signal?.aborted ? `when the carry stopped (${signal.reason instanceof Error ? signal.reason.message : String(signal.reason)})`
      : `within ${MOVE_BUNDLE_PHASE_DEADLINE_MS / 1000} s`;
    throw new RefUpdateUnfinished(`The update of ${incomingCommitsRef(id)} had not finished ${why}; it may still land`, { cause: signal?.aborted ? signal.reason : err });
  }
  return head;
}

export type FileBodyStream = { read(limit: number): Promise<Uint8Array> };

/** The hidden ref's update was still running when its wait ended: not a refusal, an unknown outcome. */
export class RefUpdateUnfinished extends Error {}

/**
 * The receiving machine's side of a push: the header's repo must be
 * registered here once; the body is checked, `received` is called (the
 * sender's wait then starts again, for the store), and the bundle is stored
 * and the hidden ref updated only while the pairing still holds.
 */
export async function receiveMoveBundle(header: MoveBundleHeader, body: FileBodyStream, options: FileBodyOptions,
  stillPaired: () => Promise<boolean>, deps: MoveBundleDeps, received?: () => Promise<void>,
  phaseDone?: () => Promise<void>): Promise<CarriedCommits> {
  const scratch = await prepareScratch(deps, header.repo, header.id, options.signal, options.setTimer);
  return receiveBundleFile(scratch, header.size, header.sha256, body, options, async file => {
    await received?.();
    const head = await storeAndKeep(deps, scratch.repo, header.id, file, { shared: header.shared },
      async () => { if (!await stillPaired()) throw new Error("Machine is no longer paired"); }, options.signal, options.setTimer, phaseDone);
    return { head, ref: incomingCommitsRef(header.id) };
  });
}

export interface PullOptions {
  signal?: AbortSignal;
  setTimer?: Timer;
  /** Called when this machine is ready to ask, and when the body is in: the CLI's wait starts again between phases. */
  onPhase?: () => void;
  /** Run before anything is stored and right before the hidden ref is updated: a pairing or requester that is gone throws. */
  allowed?: () => Promise<void>;
}

/**
 * The pulling machine's side: `fetch` writes the bundle's body to the sink
 * it is given (a scratch file in this machine's registered repo `repoName`)
 * and returns the head and size the other machine announced. A bundle that
 * holds that head is stored and the hidden ref updated. Size 0 carries
 * nothing: the announced head must then already be here, in `shared`'s history.
 */
export async function pullAgentBundle(repoName: string, id: string, shared: string, deps: MoveBundleDeps,
  fetch: (sink: (chunk: Uint8Array) => Promise<void>) => Promise<{ head: string; size: number }>, options: PullOptions = {}): Promise<CarriedCommits> {
  const { signal } = options;
  const { repo, dir, file, handle } = await prepareScratch(deps, repoName, id, signal, options.setTimer);
  try {
    options.onPhase?.();
    let announced: { head: string; size: number };
    try { announced = await fetch(chunk => writeWhole(handle, chunk)); }
    finally { await handle.close(); }
    options.onPhase?.();
    if (announced.size === 0) {
      const here = await withinPhaseDeadline(`Checking the commits of ${id}`, async stopping => await hasCommit(deps.run, repo.path, announced.head, stopping)
        && (await deps.run(["git", "-C", repo.path, "merge-base", "--is-ancestor", announced.head, shared], stopping)).exitCode === 0, signal, options.setTimer);
      if (!here) throw new Error(`The commits of ${id} are not all here (head ${announced.head.slice(0, 10)})`);
      return { head: announced.head, ref: null };
    }
    const head = await storeAndKeep(deps, repo, id, file, { expectedHead: announced.head, shared },
      options.allowed ?? (async () => {}), signal, options.setTimer, options.onPhase);
    return { head, ref: incomingCommitsRef(id) };
  } finally {
    // Not awaited: removing it must not hold the bundle slot.
    void removeScratch(dir);
  }
}

/** A carry the CLI hands to this machine's ib watch: push from here, or pull from the paired machine. */
export type MoveCommitsRequest = MoveBundleRequest & { direction: "push" | "pull" };

export function parseMoveCommitsRequest(raw: Record<string, unknown>): MoveCommitsRequest {
  const { direction } = raw;
  if (direction !== "push" && direction !== "pull") throw new Error("Unknown carry direction");
  return { direction, ...parseMoveBundleRequest(raw) };
}
