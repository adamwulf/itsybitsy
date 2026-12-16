import { mkdir, mkdtemp, open, rm, stat } from "fs/promises";
import { join } from "path";
import type { Agent } from "../agents";
import { isStoredRepoName, type RepoEntry } from "../registry";
import * as runtimeNames from "../runtime-names";
import { isValidAgentId } from "../validation";
import {
  createAgentBundle, importAgentBundle, incomingCommitsRef, MAX_MOVE_BUNDLE_BYTES, OBJECT_ID, type RunCommand,
} from "./move-commits";
import { requireSendFin, streamFileBody, type FileBodyOptions } from "./send-frame";

/**
 * Carrying an agent's commits to a paired machine as a git bundle over the
 * trusted link (SPEC §20.4 "Carrying commits"), in either direction: `move-bundle`
 * pushes a bundle from the machine that has the agent, and `move-bundle-fetch`
 * pulls one from it. The receiving machine fetches the bundle into a hidden
 * ref, `refs/itsybitsy/incoming/<id>`, until a move places it.
 */

export const MOVE_BUNDLE_OP = "move-bundle";
export const MOVE_BUNDLE_FETCH_OP = "move-bundle-fetch";
const MAX_ID_CHARS = 255;

export interface MoveBundleDeps {
  listRepos(): Promise<RepoEntry[]>;
  /** One registered repo's agent `id`, as `ib retire` would find it. */
  resolveAgent(id: string, repo: RepoEntry): Promise<{ agent: Agent | null }>;
  run: RunCommand;
}

/** The frame header of a pushed bundle: its body follows, `size` bytes with this SHA-256. */
export interface MoveBundleHeader { op: typeof MOVE_BUNDLE_OP; repo: string; id: string; size: number; sha256: string }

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
  const { op, repo, id, size, sha256 } = value as Record<string, unknown>;
  if (op !== MOVE_BUNDLE_OP || !isRepoName(repo) || !isAgentId(id) || typeof size !== "number" || !Number.isSafeInteger(size) ||
      size < 1 || size > MAX_MOVE_BUNDLE_BYTES || typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256)) {
    throw new Error("Malformed move-bundle header");
  }
  return { op, repo, id, size, sha256 };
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

/** The one repo registered under registry name `name` here, ignoring case. */
async function registeredRepo(deps: Pick<MoveBundleDeps, "listRepos">, name: string): Promise<RepoEntry> {
  const matching = (await deps.listRepos()).filter(repo => repo.name.toLowerCase() === name.toLowerCase());
  if (matching.length !== 1) throw new Error("Repo is not uniquely registered on this machine");
  return matching[0]!;
}

/** A fresh scratch folder for one bundle under the repo's runtime folder; the caller removes it. */
async function bundleScratch(repoPath: string): Promise<string> {
  const root = join(runtimeNames.runtimeDir(repoPath), "move-bundles");
  await mkdir(root, { recursive: true, mode: 0o700 });
  return mkdtemp(join(root, "bundle-"));
}

/**
 * A built bundle: `file` (in a scratch folder, named `0`, as the peer link
 * streams a staged body) and its size, or no file when the branch adds no
 * commit after the shared one. `cleanup` removes the scratch folder.
 */
export interface BuiltBundle { head: string; file: string | null; size: number; dir: string; cleanup(): Promise<void> }

/** Bundle agent `id`'s commits after `shared`, on the machine that has the agent. */
export async function bundleAgentCommits(request: MoveBundleRequest, deps: MoveBundleDeps, signal?: AbortSignal): Promise<BuiltBundle> {
  const repo = await registeredRepo(deps, request.repo);
  const { agent } = await deps.resolveAgent(request.id, repo);
  if (!agent || agent.id !== request.id) throw new Error(`Agent not found: ${request.id}`);
  const dir = await bundleScratch(repo.path);
  const cleanup = () => rm(dir, { recursive: true, force: true });
  try {
    const file = join(dir, "0");
    const created = await createAgentBundle(deps.run, repo.path, request.id, request.shared, file, signal);
    if (created.empty) return { head: created.head, file: null, size: 0, dir, cleanup };
    const { size } = await stat(file);
    if (size > MAX_MOVE_BUNDLE_BYTES) throw new Error(`The commits of ${request.id} make a bundle over ${MAX_MOVE_BUNDLE_BYTES / 1024 / 1024} MiB`);
    return { head: created.head, file, size, dir, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

/**
 * Receive a bundle body into a scratch file, check its size and SHA-256, and
 * hand the file to `use` (then remove it). `body` ends at FIN after it.
 */
export async function receiveBundleFile<T>(repoPath: string, size: number, sha256: string, body: Pick<FileBodyStream, "read">,
  options: FileBodyOptions, use: (file: string) => Promise<T>): Promise<T> {
  const dir = await bundleScratch(repoPath);
  try {
    const file = join(dir, "bundle");
    const handle = await open(file, "wx", 0o600);
    let digest: string;
    try { digest = await streamFileBody(body, size, async chunk => { await handle.write(chunk); }, options); }
    finally { await handle.close(); }
    if (digest !== sha256) throw new Error("The bundle arrived damaged (SHA-256 mismatch)");
    await requireSendFin(body, options);
    return await use(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

type FileBodyStream = { read(limit: number): Promise<Uint8Array> };

/**
 * The receiving machine's side of a push: the header's repo must be
 * registered here once; the body is checked and, with the pairing still
 * held, fetched into the hidden ref.
 */
export async function receiveMoveBundle(header: MoveBundleHeader, body: FileBodyStream, options: FileBodyOptions,
  stillPaired: () => Promise<boolean>, deps: MoveBundleDeps): Promise<CarriedCommits> {
  const repo = await registeredRepo(deps, header.repo);
  return receiveBundleFile(repo.path, header.size, header.sha256, body, options, async file => {
    if (!await stillPaired()) throw new Error("Machine is no longer paired");
    const head = await importAgentBundle(deps.run, repo.path, header.id, file, options.signal);
    return { head, ref: incomingCommitsRef(header.id) };
  });
}

/**
 * The pulling machine's side: `fetch` writes the bundle's body to the sink
 * it is given (a scratch file in this machine's registered repo `repoName`)
 * and returns the head and size the other machine announced. The file is then
 * fetched into the hidden ref; size 0 carries nothing.
 */
export async function pullAgentBundle(repoName: string, id: string, deps: MoveBundleDeps,
  fetch: (sink: (chunk: Uint8Array) => Promise<void>) => Promise<{ head: string; size: number }>, signal?: AbortSignal): Promise<CarriedCommits> {
  const repo = await registeredRepo(deps, repoName);
  const dir = await bundleScratch(repo.path);
  try {
    const file = join(dir, "bundle");
    const handle = await open(file, "wx", 0o600);
    let announced: { head: string; size: number };
    try { announced = await fetch(async chunk => { await handle.write(chunk); }); }
    finally { await handle.close(); }
    if (announced.size === 0) return { head: announced.head, ref: null };
    const head = await importAgentBundle(deps.run, repo.path, id, file, signal);
    if (head !== announced.head) throw new Error(`The commits of ${id} did not arrive whole`);
    return { head, ref: incomingCommitsRef(id) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** A carry the CLI hands to this machine's ib watch: push from here, or pull from the paired machine. */
export type MoveCommitsRequest = MoveBundleRequest & { direction: "push" | "pull" };

export function parseMoveCommitsRequest(raw: Record<string, unknown>): MoveCommitsRequest {
  const { direction } = raw;
  if (direction !== "push" && direction !== "pull") throw new Error("Unknown carry direction");
  return { direction, ...parseMoveBundleRequest(raw) };
}
