/**
 * `o` and `O` on a paired machine's agent (SPEC §20.4 "Remote agent diffs"):
 * the host's capture over real git repos, served by the `agent-diff` op over
 * the in-memory link and read back by `requestAgentDiff`, then the viewer's
 * copy built by `prepareDiffCopy`; the capture's bounds (deadline,
 * disconnect, output bounds, admission); and the dialer's header parser.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Subprocess } from "bun";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Agent } from "../agents";
import { REPO_COORDINATOR_TYPE } from "../coordinator-type-names";
import { agentDir, agentWorktree } from "../runtime-names";
import { makeAgent, waitFor } from "../test-utils";
import type { SpawnFn, SpawnResult } from "../types";
import { readAgentProbe, type DeadlineTimer } from "./agent-reads";
import {
  captureAgentDiff, EMPTY_DIFF, MAX_AGENT_DIFF_BYTES, MAX_MANAGER_REF_CHARS, MissingDiffBaseError, PEER_AGENT_DIFF_DEADLINE_MS,
  PEER_AGENT_DIFF_OUTPUT_BYTES, prepareDiffCopy, SHARED_CHECKOUT_DIFF_REF, type AgentDiff, type AgentDiffBase, type AgentDiffBounds,
} from "./agent-diff";
import { irohAddonLoaderCtx } from "./iroh";
import {
  DIFF_HASH_CHUNK_BYTES, PEER_CLOSE, PEER_MAX_REPLY_BYTES, PeerBusyReply, PeerErrorReply, requestAgentDiff, requestAgentProbe, RightPaneReadSlots, serveTrustedConnection,
  type PeerResponderDeps,
} from "./peer-link";
import { encodeFrameHeader } from "./send-frame";
import { catchDefaultDeadline } from "./test-default-deadline";
import { createFakeClock, createMemoryLink, type MemoryConnection } from "./test-pair-transport";
import { IDLE_TIMEOUT_MS } from "./transfer-limits";
import { stagingArea, sweepDiffCopies } from "./transfer-owner";

const ID_A = "a1".repeat(32);
const ID_B = "b2".repeat(32);

beforeEach(() => {
  irohAddonLoaderCtx.set(async () => {
    throw new Error("an agent-diff test loaded the iroh addon");
  });
});
afterEach(() => irohAddonLoaderCtx.reset());

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "ib-agent-diff-")); });
afterEach(() => rm(root, { recursive: true, force: true }));

const commit = (cwd: string, message: string) =>
  Bun.$`git -c user.name=test -c user.email=test@example.org -c commit.gpgsign=false commit -qm ${message}`.cwd(cwd).quiet();

/**
 * B serves the trusted ALPN with `deps` on its end of a memory link; A's end
 * dials. `written` records every write and finish B's responder makes on a
 * request stream, attempted ones included.
 */
function serve(deps: Partial<PeerResponderDeps>) {
  const link = createMemoryLink(ID_A, ID_B);
  const written: string[] = [];
  const acceptBi = link.b.acceptBi.bind(link.b);
  link.b.acceptBi = async () => {
    const stream = await acceptBi();
    const write = stream.write.bind(stream);
    const finish = stream.finish.bind(stream);
    stream.write = async bytes => { written.push(new TextDecoder().decode(bytes)); return write(bytes); };
    stream.finish = async () => { written.push("FIN"); return finish(); };
    return stream;
  };
  const done = serveTrustedConnection(link.b, {
    setTimer: createFakeClock().setTimer,
    snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }),
    peerName: async () => "Alice",
    log: () => {},
    ...deps,
  });
  return {
    a: link.a,
    written,
    close: async () => { link.a.close(PEER_CLOSE.done, "done"); await done; },
  };
}

/** The capture over `agents`, as `startDashboard` gives it to the responder, under `bounds` when given. */
const capturing = (agents: Agent[], bounds?: AgentDiffBounds): Partial<PeerResponderDeps> => ({
  captureDiff: (repo, id, base, signal) => captureAgentDiff(agents, repo, id, base, { signal, ...(bounds && { bounds }) }),
});

/** One raw JSON request on A's end: the reply bytes, or the error. */
async function rawRequest(conn: MemoryConnection, request: unknown): Promise<Uint8Array> {
  const stream = await conn.openBi();
  await stream.writeAll(new TextEncoder().encode(JSON.stringify(request)));
  await stream.finish();
  return stream.readToEnd(PEER_MAX_REPLY_BYTES);
}

const decode = (bytes: Uint8Array) => JSON.parse(new TextDecoder().decode(bytes));

test("a remote diff round trip reproduces committed additions, uncommitted text and binary changes at the base", async () => {
  const repo = join(root, "app");
  const worktree = join(root, "worker", "repo");
  await mkdir(repo);
  await Bun.$`git init -qb main`.cwd(repo).quiet();
  await Bun.write(join(repo, "tracked"), "before\n");
  await Bun.write(join(repo, "image"), Buffer.from([0, 1, 2]));
  await Bun.$`git add tracked image`.cwd(repo).quiet();
  await commit(repo, "base");
  const base = (await Bun.$`git rev-parse HEAD`.cwd(repo).text()).trim();
  await Bun.$`git worktree add -qb worker ${worktree}`.cwd(repo).quiet();
  const agent = makeAgent({ id: "worker", repoRegistryName: "App", repoPath: repo });
  agent.storageDir = join(root, "worker");
  const side = serve(capturing([agent]));
  try {
    const read = () => requestAgentDiff(side.a, "app", "worker", "main");
    await Bun.write(join(worktree, "untracked"), "ignore");
    await expect(read()).rejects.toThrow(EMPTY_DIFF);
    await expect(requestAgentDiff(side.a, "other", "worker", "main")).rejects.toThrow("Agent not found");
    const added = "nested/雪 file.txt";
    await Bun.write(join(worktree, added), "committed\n");
    await Bun.$`git add -- ${added}`.cwd(worktree).quiet();
    await commit(worktree, "addition");
    await Bun.write(join(worktree, "tracked"), "edited without staging\n".repeat(50_000));
    await Bun.write(join(worktree, "image"), Buffer.from([0, 4, 5, 0]));
    const expected = (await Bun.$`git diff --binary ${base}`.cwd(worktree).quiet()).stdout;
    await Bun.$`git config diff.noprefix true`.cwd(worktree).quiet();
    await Bun.$`git config diff.mnemonicPrefix true`.cwd(worktree).quiet();
    await Bun.$`git config diff.relative true`.cwd(worktree).quiet();
    await Bun.$`git config core.quotePath false`.cwd(worktree).quiet();
    await Bun.$`git config color.ui always`.cwd(worktree).quiet();
    const diff = await read();
    expect(diff.base).toBe(base);
    expect(diff.manager).toBeNull();
    expect(diff.patch.length).toBeGreaterThan(1_048_576);
    expect(diff.patch.equals(expected)).toBe(true);
    expect(diff.patch.toString()).toContain("GIT binary patch");

    const staging = join(root, "staging");
    const cwd = await prepareDiffCopy(repo, "App", "Laptop B", diff, staging);
    expect((await Bun.$`git rev-parse HEAD`.cwd(cwd).text()).trim()).toBe(base);
    expect((await Bun.$`git merge-base HEAD main`.cwd(cwd).text()).trim()).toBe(base);
    expect((await Bun.$`git diff --binary ${base}`.cwd(cwd).quiet()).stdout.equals(expected)).toBe(true);
    expect(await Bun.file(join(cwd, "image")).bytes()).toEqual(Uint8Array.of(0, 4, 5, 0));
    expect(await Bun.file(join(cwd, added)).text()).toBe("committed\n");
    expect(existsSync(join(cwd, "untracked"))).toBe(false);
    const missing = "e".repeat(40);
    const lacking = prepareDiffCopy(repo, "App", "Laptop B", { ...diff, base: missing }, staging);
    await expect(lacking).rejects.toThrow(`Fetch or pull App first: commit ${missing} from Laptop B is not in your copy`);
    // Its own class, which the remote handle pulls on (agent-handle.ts diffCopy).
    await expect(lacking).rejects.toBeInstanceOf(MissingDiffBaseError);
    const broken = prepareDiffCopy(repo, "App", "Laptop B", { ...diff, patch: Buffer.from("broken") }, staging);
    await expect(broken).rejects.toThrow(/^error: No valid patches in input/);
    await expect(broken).rejects.not.toBeInstanceOf(MissingDiffBaseError);
    expect(await readdir(join(staging, "diffs"))).toHaveLength(1);
    await rm(worktree, { recursive: true });
    await expect(read()).rejects.toThrow("Worktree no longer exists");
  } finally { await side.close(); }
});

describe("the manager base (O) over real git repos", () => {
  let base: string;
  let repo: string;
  let viewer: string;
  let agents: Agent[];
  const worker = () => agents.find(a => a.id === "worker")!;

  /**
   * The host's repo `app`: main, then the manager `mgr` on `agent/mgr` (its
   * own worktree), which commits before and after `worker` forks.
   * - `idle` forks from `agent/mgr` before the manager's first commit and
   *   changes nothing: its worktree is the merge base, and its diff is the
   *   manager's commits only.
   * - `worker` forks from `agent/mgr` after the manager's first commit,
   *   commits a text and a binary change, then edits, stages, deletes and
   *   adds files without committing, and leaves an untracked file.
   * - `same` forks from the manager's tip and changes nothing: an empty diff.
   * - `orphan` has no manager; `stray`'s manager has no branch.
   * The viewer's repo is a clone of main alone, so the manager's commits
   * exist only on the host, as on two machines.
   */
  beforeEach(async () => {
    repo = join(root, "app");
    await mkdir(repo);
    await Bun.$`git init -qb main`.cwd(repo).quiet();
    await Bun.write(join(repo, "tracked"), "before\n");
    await Bun.write(join(repo, "image.bin"), Uint8Array.of(0, 1, 2, 0xff));
    await Bun.write(join(repo, "doomed.txt"), "deleted by the worker\n");
    await Bun.$`git add tracked image.bin doomed.txt`.cwd(repo).quiet();
    await commit(repo, "base");
    base = (await Bun.$`git rev-parse HEAD`.cwd(repo).text()).trim();
    viewer = join(root, "viewer");
    await Bun.$`git clone -q --single-branch --branch main -- ${repo} ${viewer}`.quiet();

    const managerTree = agentWorktree(repo, "mgr");
    await Bun.$`git worktree add -qb agent/mgr ${managerTree} main`.cwd(repo).quiet();
    await Bun.$`git worktree add -qb agent/idle ${agentWorktree(repo, "idle")} agent/mgr`.cwd(repo).quiet();
    await Bun.write(join(managerTree, "manager.txt"), "manager work before the fork\n");
    await Bun.$`git add manager.txt`.cwd(managerTree).quiet();
    await commit(managerTree, "manager before the fork");
    await Bun.$`git worktree add -qb agent/worker ${agentWorktree(repo, "worker")} agent/mgr`.cwd(repo).quiet();
    // The manager's later commits: on its branch only, a text and a binary change among them.
    await Bun.write(join(managerTree, "manager-later.txt"), "manager only, after the fork\n");
    await Bun.write(join(managerTree, "tracked"), "the manager's edit\n");
    await Bun.write(join(managerTree, "image.bin"), Uint8Array.of(9, 9, 0, 9));
    await Bun.$`git add manager-later.txt tracked image.bin`.cwd(managerTree).quiet();
    await commit(managerTree, "manager later");
    await Bun.$`git worktree add -qb agent/same ${agentWorktree(repo, "same")} agent/mgr`.cwd(repo).quiet();

    const tree = agentWorktree(repo, "worker");
    await Bun.write(join(tree, "worker.txt"), "committed by the worker\n");
    await Bun.write(join(tree, "image.bin"), Uint8Array.of(0, 4, 5, 0, 0x1b));
    await Bun.$`git add worker.txt image.bin`.cwd(tree).quiet();
    await commit(tree, "worker change");
    await Bun.write(join(tree, "worker.txt"), "an uncommitted edit\n");
    await Bun.write(join(tree, "nested/雪 staged.txt"), "staged, never committed\n");
    await Bun.$`git add -- ${"nested/雪 staged.txt"}`.cwd(tree).quiet();
    await rm(join(tree, "doomed.txt"));
    await Bun.write(join(tree, "untracked.txt"), "never added\n");

    const agent = (id: string, manager: string | null) => {
      const a = makeAgent({ id, repoName: "App", repoRegistryName: "App", repoPath: repo, state: "running" });
      a.meta.manager = manager;
      return a;
    };
    agents = [agent("worker", "mgr"), agent("idle", "mgr"), agent("same", "mgr"), agent("orphan", null), agent("stray", "gone")];
    agents[3]!.storageDir = join(root, "orphan-storage");
    await Bun.$`git worktree add -q --detach ${join(root, "orphan-storage", "repo")} main`.cwd(repo).quiet();
    agents[4]!.storageDir = join(root, "stray-storage");
    await Bun.$`git worktree add -q --detach ${join(root, "stray-storage", "repo")} main`.cwd(repo).quiet();
  });

  /** The host's own `git diff --binary agent/mgr` in the agent's worktree: what its local O shows. */
  const hostDiff = (id: string) => Bun.$`git diff --binary agent/mgr`.cwd(agentWorktree(repo, id)).quiet().then(r => r.stdout);

  /**
   * The tracked files a diff tool sees in `cwd`, with their contents' hashes:
   * the index's entries that exist on disk (a deletion the host has not
   * staged is still in its index, and gone from the copy's).
   */
  async function trackedFiles(cwd: string): Promise<Record<string, string>> {
    const names = (await Bun.$`git ls-files -z`.cwd(cwd).text()).split("\0").filter(Boolean);
    const files: Record<string, string> = {};
    for (const name of names) {
      const file = Bun.file(join(cwd, name));
      if (await file.exists()) files[name] = createHash("sha256").update(await file.bytes()).digest("hex");
    }
    return files;
  }

  test("the copy's git diff agent/mgr is the host's, with committed, uncommitted, staged, deleted and binary changes, and its manager's later commits", async () => {
    const side = serve(capturing(agents));
    try {
      const diff = await requestAgentDiff(side.a, "app", "worker", "manager");
      expect(diff.base).toBe(base);
      expect(diff.manager?.ref).toBe("agent/mgr");
      // Two patches from the merge base: to the worktree, and to the manager's tip.
      expect(diff.patch.equals((await Bun.$`git diff --binary ${base} --`.cwd(agentWorktree(repo, "worker")).quiet()).stdout)).toBe(true);
      expect(diff.manager!.patch.equals((await Bun.$`git diff --binary ${base} agent/mgr --`.cwd(repo).quiet()).stdout)).toBe(true);

      const cwd = await prepareDiffCopy(viewer, "App", "Laptop B", diff, join(root, "staging"));
      // The viewer never had the manager's commits: its branch is built from the patch, with the host's tree.
      expect((await Bun.$`git rev-parse agent/mgr^{tree}`.cwd(cwd).text()).trim())
        .toBe((await Bun.$`git rev-parse agent/mgr^{tree}`.cwd(repo).text()).trim());
      expect((await Bun.$`git rev-parse agent/mgr^`.cwd(cwd).text()).trim()).toBe(base);
      expect((await Bun.$`git rev-parse HEAD`.cwd(cwd).text()).trim()).toBe(base);
      expect((await Bun.$`git rev-parse main`.cwd(cwd).text()).trim()).toBe(base);
      const copied = (await Bun.$`git diff --binary agent/mgr`.cwd(cwd).quiet()).stdout;
      expect(copied.equals(await hostDiff("worker"))).toBe(true);
      expect(copied.toString()).toContain("GIT binary patch");
      expect(copied.toString()).toContain("manager-later.txt");
      // The files the tool sees: the host's tracked files, and no untracked one.
      expect(await trackedFiles(cwd)).toEqual(await trackedFiles(agentWorktree(repo, "worker")));
      expect(await Bun.file(join(cwd, "image.bin")).bytes()).toEqual(Uint8Array.of(0, 4, 5, 0, 0x1b));
      expect(await Bun.file(join(cwd, "nested/雪 staged.txt")).text()).toBe("staged, never committed\n");
      expect(existsSync(join(cwd, "doomed.txt"))).toBe(false);
      expect(existsSync(join(cwd, "untracked.txt"))).toBe(false);
      // The viewer's own repo is untouched.
      expect((await Bun.$`git branch --list agent/mgr`.cwd(viewer).text()).trim()).toBe("");
    } finally { await side.close(); }
  });

  test("remote O and the Git Status count use the host's shared checkout for coordinator-managed workers", async () => {
    await Bun.$`git switch -qc topic/shared`.cwd(repo).quiet();
    await Bun.write(join(repo, "existing.txt"), "shared work before spawn\n");
    await Bun.$`git add existing.txt`.cwd(repo).quiet();
    await commit(repo, "shared branch work");
    const fork = (await Bun.$`git rev-parse HEAD`.cwd(repo).text()).trim();
    await Bun.$`git fetch -q ${repo} topic/shared`.cwd(viewer).quiet();
    const worker = makeAgent({ id: "shared-worker", repoName: "App", repoRegistryName: "App", repoPath: repo, state: "running" });
    worker.meta.manager = "repo-coord";
    await Bun.write(join(agentDir(repo, worker.meta.manager), "meta.json"),
      JSON.stringify({ id: worker.meta.manager, worktree: false, agentType: REPO_COORDINATOR_TYPE }));
    const worktree = agentWorktree(repo, worker.id);
    await Bun.$`git worktree add -qb agent/shared-worker ${worktree} HEAD`.cwd(repo).quiet();
    await Bun.write(join(worktree, "worker.txt"), "worker change\n");
    await Bun.$`git add worker.txt`.cwd(worktree).quiet();
    await commit(worktree, "worker change");
    await Bun.write(join(repo, "later.txt"), "shared work after spawn\n");
    await Bun.$`git add later.txt`.cwd(repo).quiet();
    await commit(repo, "shared tip");
    const tip = (await Bun.$`git rev-parse HEAD`.cwd(repo).text()).trim();

    const side = serve({
      ...capturing([worker]),
      readProbe: (repoName, id, signal) => readAgentProbe(() => ({ agents: [worker], liveTmuxSessions: new Set() }), repoName, id, {
        signal, bounds: { deadlineMs: 10_000, maxBytes: PEER_AGENT_DIFF_OUTPUT_BYTES, spawn: Bun.spawn as SpawnFn },
      }),
    });
    try {
      expect((await requestAgentProbe(side.a, "app", worker.id)).git.commits).toBe(1);
      const diff = await requestAgentDiff(side.a, "app", worker.id, "manager");
      expect(diff.base).toBe(fork);
      expect(diff.manager?.ref).toBe(SHARED_CHECKOUT_DIFF_REF);
      const cwd = await prepareDiffCopy(viewer, "App", "Laptop B", diff, join(root, "staging"));
      const copied = await Bun.$`git diff --binary ${SHARED_CHECKOUT_DIFF_REF}`.cwd(cwd).text();
      expect(copied).toBe(await Bun.$`git diff --binary ${tip}`.cwd(worktree).text());
      expect(copied).toContain("+worker change");
      expect(copied).toContain("-shared work after spawn");
    } finally { await side.close(); }
  });

  test("an agent that changed nothing while its manager committed: an empty worktree patch, and the copy shows the manager's later commits", async () => {
    const side = serve(capturing(agents));
    try {
      // `o` shows nothing for it.
      await expect(requestAgentDiff(side.a, "app", "idle", "main")).rejects.toThrow(new PeerErrorReply(EMPTY_DIFF));
      const diff = await requestAgentDiff(side.a, "app", "idle", "manager");
      expect(diff.manager?.ref).toBe("agent/mgr");
      expect(diff.patch.length).toBe(0);
      expect(diff.manager!.patch.toString()).toContain("manager-later.txt");
      const cwd = await prepareDiffCopy(viewer, "App", "Laptop B", diff, join(root, "staging"));
      const copied = (await Bun.$`git diff --binary agent/mgr`.cwd(cwd).quiet()).stdout;
      expect(copied.toString()).toContain("manager.txt");
      expect(copied.equals(await hostDiff("idle"))).toBe(true);
      expect(await trackedFiles(cwd)).toEqual(await trackedFiles(agentWorktree(repo, "idle")));
    } finally { await side.close(); }
  });

  test("a worktree whose tree is the manager tip's: a remote O shows the local empty-diff notice, as the main base does for its own", async () => {
    const side = serve(capturing(agents));
    try {
      await expect(requestAgentDiff(side.a, "app", "same", "manager")).rejects.toThrow(new PeerErrorReply(EMPTY_DIFF));
      // `o` on the same agent is not empty: the manager's commits are on its branch.
      expect((await requestAgentDiff(side.a, "app", "same", "main")).manager).toBeNull();
    } finally { await side.close(); }
  });

  test("the local O's refusals: no manager, a manager branch that is gone, a worktree that is gone", async () => {
    const side = serve(capturing(agents));
    try {
      await expect(requestAgentDiff(side.a, "app", "orphan", "manager")).rejects.toThrow("Agent has no manager — use 'o' to diff against main");
      await expect(requestAgentDiff(side.a, "app", "stray", "manager"))
        .rejects.toThrow("Manager branch agent/gone not found — manager may have been merged or retired");
      await rm(agentWorktree(repo, "worker"), { recursive: true, force: true });
      await expect(requestAgentDiff(side.a, "app", "worker", "manager")).rejects.toThrow("Worktree no longer exists — agent may have been merged");
    } finally { await side.close(); }
  });

  test("the manager comes from the agent's own record: a request cannot name it, and a manager id that is not an agent id is not found", async () => {
    worker().meta.manager = "--output=/tmp/x";
    const side = serve(capturing(agents));
    try {
      const reply = decode(await rawRequest(side.a, { op: "agent-diff", repo: "app", id: "worker", base: "manager", manager: "same", ref: "agent/same" }));
      expect(reply).toEqual({ op: "error", reason: "Manager branch agent/--output=/tmp/x not found — manager may have been merged or retired" });
    } finally { await side.close(); }
  });

  test("wrong repo, unknown agent and a coordinator are refused for both bases", async () => {
    const coordinator = makeAgent({ id: "coord", repoName: "App", repoRegistryName: "App", repoPath: repo, meta: { agentType: REPO_COORDINATOR_TYPE } as Agent["meta"] });
    const broken = makeAgent({ id: "broken", repoName: "App", repoRegistryName: "App", repoPath: repo });
    broken.metadataError = "unreadable meta.json";
    const side = serve(capturing([...agents, coordinator, broken]));
    try {
      for (const base of ["main", "manager"] as const) {
        await expect(requestAgentDiff(side.a, "other", "worker", base)).rejects.toThrow(new PeerErrorReply("Agent not found"));
        await expect(requestAgentDiff(side.a, "app", "nobody", base)).rejects.toThrow(new PeerErrorReply("Agent not found"));
        await expect(requestAgentDiff(side.a, "app", "broken", base)).rejects.toThrow(new PeerErrorReply("Agent not found"));
        await expect(requestAgentDiff(side.a, "APP", "coord", base)).rejects.toThrow(new PeerErrorReply("Remote coordinators are read-only"));
      }
      // The repo's registry name matches ignoring case.
      expect((await requestAgentDiff(side.a, "APP", "worker", "manager")).manager?.ref).toBe("agent/mgr");
    } finally { await side.close(); }
  });

  test("a peer removed while the capture runs gets nothing: the connection closes as not a peer", async () => {
    let checks = 0;
    const side = serve({ ...capturing(agents), peerName: async () => ++checks >= 4 ? null : "Alice" });
    try {
      await expect(requestAgentDiff(side.a, "app", "worker", "manager")).rejects.toThrow();
      expect(side.a.closeInfo()).toEqual({ byPeer: true, code: PEER_CLOSE.notPeer, reason: "not a peer" });
      expect(side.written).toEqual([]);
      expect(checks).toBe(4);
    } finally { await side.close(); }
  });

  test("with an external diff and a textconv filter configured, the capture runs neither and its patches are git's own", async () => {
    const dir = await mkdtemp(join(root, "helper-"));
    const ran = join(dir, "ran");
    await Bun.write(join(dir, "helper.sh"), `#!/bin/sh\necho ran >> '${ran}'\necho "HELPER OUTPUT"\n`);
    await chmod(join(dir, "helper.sh"), 0o755);
    await Bun.write(join(dir, "attributes"), "*.bin diff=hex\n");
    const config: Record<string, string> = {
      "diff.external": join(dir, "helper.sh"), "core.attributesFile": join(dir, "attributes"), "diff.hex.textconv": join(dir, "helper.sh"),
    };
    const env: Record<string, string | undefined> = { ...process.env, GIT_CONFIG_COUNT: String(Object.keys(config).length) };
    Object.entries(config).forEach(([key, value], i) => {
      env[`GIT_CONFIG_KEY_${i}`] = key;
      env[`GIT_CONFIG_VALUE_${i}`] = value;
    });
    const spawn: SpawnFn = (cmd, opts) => Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", ...opts, env }) as SpawnResult;
    const side = serve(capturing(agents, { deadlineMs: 10_000, maxBytes: PEER_AGENT_DIFF_OUTPUT_BYTES, patchBytes: MAX_AGENT_DIFF_BYTES, spawn }));
    try {
      const diff = await requestAgentDiff(side.a, "app", "worker", "manager");
      expect(diff.patch.toString()).not.toContain("HELPER OUTPUT");
      expect(diff.manager!.patch.toString()).toContain("GIT binary patch");
      expect(await Bun.file(ran).exists()).toBe(false);
    } finally { await side.close(); }
  });

  test("a patch past the patch bound stops that git and refuses the capture: the worktree's, then the manager's", async () => {
    // Every patch is cut at 16 bytes: the worker's patches are far longer, and idle's worktree patch is empty.
    const side = serve(capturing(agents, { deadlineMs: 10_000, maxBytes: PEER_AGENT_DIFF_OUTPUT_BYTES, patchBytes: 16 }));
    try {
      await expect(requestAgentDiff(side.a, "app", "worker", "main")).rejects.toThrow(new PeerErrorReply("Agent diff exceeds 64 MiB"));
      await expect(requestAgentDiff(side.a, "app", "worker", "manager")).rejects.toThrow(new PeerErrorReply("Agent diff exceeds 64 MiB"));
      await expect(requestAgentDiff(side.a, "app", "idle", "manager")).rejects.toThrow(new PeerErrorReply("Manager branch diff exceeds 64 MiB"));
    } finally { await side.close(); }
  });

  // --- The host's bounds: a stand-in for one git command, its own process group, and the deadline seam.

  /**
   * A git that starts a helper which outlives it, as an external program
   * would: `sleep 60` in the background, its pid written to `pidFile`, then
   * `sleep 60` itself.
   */
  const helperGit = (pidFile: string) => ["sh", "-c", `sleep 60 & echo $! > '${pidFile}'; sleep 60`];
  const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const helperPid = async (pidFile: string) => Number((await Bun.file(pidFile).text()).trim());
  const helperReady = async (pidFile: string) => await Bun.file(pidFile).exists() && (await Bun.file(pidFile).text()).trim() !== "";

  /** The git subcommand of a capture command: `git -C <tree> [-c k=v]… <sub> …`. */
  const subcommand = (cmd: string[]) => {
    let i = 3;
    while (cmd[i] === "-c") i += 2;
    return cmd[i] === "diff" && cmd.includes("--binary") ? "patch" : cmd[i]!;
  };

  /** A spawn that runs real git, except `sub` (see {@link subcommand}), which runs `standIn`; it records every command and stand-in. */
  function standIn(sub: string, stand_in: string[]) {
    const spawned: string[] = [];
    const procs: Subprocess[] = [];
    const spawn: SpawnFn = (cmd, opts) => {
      spawned.push(subcommand(cmd));
      if (subcommand(cmd) !== sub) return Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", ...opts }) as SpawnResult;
      const proc = Bun.spawn(stand_in, { stdout: "pipe", stderr: "pipe", ...opts });
      procs.push(proc);
      return proc as SpawnResult;
    };
    return { spawn, spawned, procs };
  }

  /** A deadline only the test fires, through the bounds' `deadlineTimer` seam. */
  function testDeadline() {
    const armed: { fire: () => void; over: boolean }[] = [];
    const deadlineTimer: DeadlineTimer = (_ms, fire) => {
      const deadline = { fire, over: false };
      armed.push(deadline);
      return () => { deadline.over = true; };
    };
    const fire = () => {
      const due = armed.filter(deadline => !deadline.over);
      if (due.length === 0) throw new Error("no capture's deadline is armed");
      for (const deadline of due) {
        deadline.over = true;
        deadline.fire();
      }
    };
    return { deadlineTimer, fire };
  }

  const bounded = (spawn: SpawnFn, deadlineTimer?: DeadlineTimer, deadlineMs = 300): AgentDiffBounds =>
    ({ deadlineMs, maxBytes: PEER_AGENT_DIFF_OUTPUT_BYTES, patchBytes: MAX_AGENT_DIFF_BYTES, spawn, ...(deadlineTimer && { deadlineTimer }) });

  // The manager base runs rev-parse, diff --quiet, merge-base, then the two patches.
  const MANAGER_COMMANDS = ["rev-parse", "diff", "merge-base", "patch", "patch"];

  test.each([
    ["main", "merge-base", ["merge-base"]],
    ["main", "patch", ["merge-base", "patch"]],
    ["manager", "rev-parse", ["rev-parse"]],
    ["manager", "diff", ["rev-parse", "diff"]],
    ["manager", "patch", ["rev-parse", "diff", "merge-base", "patch"]],
  ] as const)("the %s base past the host deadline in its %s: that git and its helper are killed and gone, nothing more runs, and the capture is refused", async (base, sub, ran) => {
    const pidFile = join(root, `${base}-${sub}.pid`);
    const { spawn, spawned, procs } = standIn(sub, helperGit(pidFile));
    const deadline = testDeadline();
    const side = serve(capturing(agents, bounded(spawn, deadline.deadlineTimer)));
    try {
      const reply = rawRequest(side.a, { op: "agent-diff", repo: "app", id: "worker", base });
      // The deadline passes once the commands before it are done and the held git runs with its helper started.
      await waitFor(async () => procs.length === 1 && await helperReady(pidFile), { message: "the stand-in git and its helper" });
      deadline.fire();
      expect(decode(await reply)).toEqual({ op: "error", reason: "Agent diff took longer than 0.3 s" });
      // Reaped before the reply went out, and its helper gone.
      expect(procs[0]!.signalCode).toBe("SIGKILL");
      expect(alive(await helperPid(pidFile))).toBe(false);
      expect(spawned).toEqual([...ran]);
      await Bun.sleep(100);
      expect(spawned).toEqual([...ran]);
    } finally { await side.close(); }
  });

  test("without a deadline timer in its bounds, the host deadline is a setTimeout of deadlineMs, cleared once the capture is refused", async () => {
    // merge-base, the main base's first command, hangs until the test fires the deadline.
    const { spawn, spawned, procs } = standIn("merge-base", ["sleep", "60"]);
    // A length nothing else in the test arms.
    const deadlineMs = 4321;
    const side = serve(capturing(agents, bounded(spawn, undefined, deadlineMs)));
    const timeouts = catchDefaultDeadline(deadlineMs);
    try {
      const reply = rawRequest(side.a, { op: "agent-diff", repo: "app", id: "worker", base: "main" });
      await waitFor(() => procs.length === 1, { message: "the stand-in git merge-base" });
      // Armed once, with the bounds' deadlineMs, before the capture's first git.
      expect(timeouts.caught.map(t => [t.fired, t.cleared])).toEqual([[false, false]]);
      timeouts.fire();
      expect(decode(await reply)).toEqual({ op: "error", reason: "Agent diff took longer than 4.321 s" });
      expect(procs[0]!.signalCode).toBe("SIGKILL");
      expect(spawned).toEqual(["merge-base"]);
      // The capture's finally cleared it.
      expect(timeouts.caught.map(t => [t.fired, t.cleared])).toEqual([[true, true]]);
    } finally {
      timeouts.restore();
      await side.close();
    }
  });

  test("the default deadline is under the dialer's 60 s wait for the reply's first bytes", () => {
    expect(PEER_AGENT_DIFF_DEADLINE_MS).toBeLessThan(IDLE_TIMEOUT_MS);
  });

  test.each(["main", "manager"] as const)("a %s capture whose requester disconnects mid-git: git and its helper are stopped and gone, nothing more runs, and nothing is sent", async base => {
    const pidFile = join(root, `${base}-disconnect.pid`);
    const { spawn, spawned, procs } = standIn("patch", helperGit(pidFile));
    const captures: Promise<AgentDiff>[] = [];
    // A deadline far past the test's: only the disconnect stops this capture.
    const side = serve({ captureDiff: (repo, id, b, signal) => {
      const capture = captureAgentDiff(agents, repo, id, b, { signal, bounds: bounded(spawn, undefined, 60_000) });
      captures.push(capture);
      return capture;
    } });
    try {
      const stream = await side.a.openBi();
      await stream.writeAll(new TextEncoder().encode(JSON.stringify({ op: "agent-diff", repo: "app", id: "worker", base })));
      await stream.finish();
      await waitFor(async () => procs.length === 1 && await helperReady(pidFile), { message: "the stand-in git and its helper" });
      side.a.close(PEER_CLOSE.done, "requester gone");
      // The capture gives up only once git and its helper are gone.
      await expect(captures[0]!).rejects.toThrow("Peer connection closed");
      expect(procs[0]!.signalCode).toBe("SIGKILL");
      expect(alive(await helperPid(pidFile))).toBe(false);
      await Bun.sleep(100);
      expect(spawned).toEqual(base === "main" ? ["merge-base", "patch"] : MANAGER_COMMANDS.slice(0, 4));
      expect(side.written).toEqual([]);
    } finally { await side.close(); }
  });

  test.each(["main", "manager"] as const)("a %s capture refused as busy runs no git", async base => {
    const { spawn, spawned } = standIn("patch", ["sleep", "60"]);
    const slots = new RightPaneReadSlots(1, 1);
    const side = serve({ ...capturing(agents, bounded(spawn)), rightPaneReads: slots });
    const release = slots.acquire(ID_A)!;
    try {
      await expect(requestAgentDiff(side.a, "app", "worker", base)).rejects.toThrow(new PeerBusyReply("busy, try again"));
      await expect(requestAgentDiff(side.a, "app", "worker", base)).rejects.toBeInstanceOf(PeerBusyReply);
      await Bun.sleep(50);
      expect(spawned).toEqual([]);
    } finally {
      release();
      await side.close();
    }
  });

  test("a capture refused at the deadline frees its slot: the next one is admitted and runs git again", async () => {
    const { spawn, spawned, procs } = standIn("patch", ["sleep", "60"]);
    const slots = new RightPaneReadSlots(1, 1);
    const deadline = testDeadline();
    const side = serve({ ...capturing(agents, bounded(spawn, deadline.deadlineTimer)), rightPaneReads: slots });
    try {
      for (const held of [1, 2]) {
        const reply = rawRequest(side.a, { op: "agent-diff", repo: "app", id: "worker", base: "main" });
        await waitFor(() => procs.length === held, { message: `capture ${held}'s stand-in patch` });
        deadline.fire();
        expect(decode(await reply)).toEqual({ op: "error", reason: "Agent diff took longer than 0.3 s" });
        await waitFor(() => slots.size === 0, { message: "the slot released" });
      }
      expect(spawned).toEqual(["merge-base", "patch", "merge-base", "patch"]);
    } finally { await side.close(); }
  });
});

describe("the agent-diff reply's hashing (plan Phase 10 review round 2)", () => {
  const sha = (body: Uint8Array) => createHash("sha256").update(body).digest("hex");
  /** `size` bytes that differ from chunk to chunk, so a chunk hashed twice or skipped changes the digest. */
  const patchOf = (size: number, seed: number) => Buffer.from(Array.from({ length: size }, (_, i) => (i * 31 + seed + (i >> 20)) & 0xff));
  // Three whole hash chunks and a few bytes; two and a few more.
  const PATCH = patchOf(3 * DIFF_HASH_CHUNK_BYTES + 5, 1);
  const MANAGER = patchOf(2 * DIFF_HASH_CHUNK_BYTES + 7, 2);
  const CAPTURED: AgentDiff = { base: "c".repeat(40), patch: PATCH, manager: { ref: "agent/mgr", patch: MANAGER } };
  /** The reply the one-shot hashing built: the header, then both patches. */
  const ONE_SHOT = Buffer.concat([
    encodeFrameHeader({
      op: "agent-diff", base: CAPTURED.base, size: PATCH.length, sha256: sha(PATCH),
      manager: { ref: "agent/mgr", size: MANAGER.length, sha256: sha(MANAGER) },
    }),
    PATCH, MANAGER,
  ]);
  const REQUEST = { op: "agent-diff", repo: "app", id: "worker", base: "manager" };

  /** One raw request on A's end: every reply byte, up to both patches' size. */
  async function rawReply(conn: MemoryConnection): Promise<Uint8Array> {
    const stream = await conn.openBi();
    await stream.writeAll(new TextEncoder().encode(JSON.stringify(REQUEST)));
    await stream.finish();
    return stream.readToEnd(2 * MAX_AGENT_DIFF_BYTES + PEER_MAX_REPLY_BYTES);
  }

  test("a timer scheduled when the capture returns fires before the reply's hashing completes, and the reply is the one-shot one", async () => {
    const order: string[] = [];
    let yields = 0;
    const box: { written?: string[] } = {};
    const side = serve({
      captureDiff: async () => {
        setTimeout(() => order.push(`timer after ${box.written!.length} writes`), 0);
        return CAPTURED;
      },
      // A slice of 0 yields after each whole chunk: three for the patch, two for the manager's.
      diffPace: { sliceMs: 0, atYield: () => { yields++; } },
    });
    box.written = side.written;
    try {
      const reply = await rawReply(side.a);
      order.push("reply");
      expect(order).toEqual(["timer after 0 writes", "reply"]);
      expect(yields).toBe(5);
      expect(Buffer.from(reply).equals(ONE_SHOT)).toBe(true);
      // The dialer checks both digests.
      const diff = await requestAgentDiff(side.a, "app", "worker", "manager");
      expect(diff.patch.equals(PATCH)).toBe(true);
      expect(diff.manager?.patch.equals(MANAGER)).toBe(true);
    } finally { await side.close(); }
  });

  test("with the default pacing the reply is the one-shot one too", async () => {
    const side = serve({ captureDiff: async () => CAPTURED });
    try {
      expect(Buffer.from(await rawReply(side.a)).equals(ONE_SHOT)).toBe(true);
      // `written` records the reply's writes, so the test above saw none before its timer.
      expect(side.written.length).toBeGreaterThan(1);
      expect(side.written.at(-1)).toBe("FIN");
    } finally { await side.close(); }
  });

  test("a disconnect during the hashing stops it at its next yield: no more hashing, nothing sent, its slot freed", async () => {
    let yields = 0;
    const slots = new RightPaneReadSlots(1, 1);
    const box: { a?: MemoryConnection } = {};
    const side = serve({
      captureDiff: async () => CAPTURED,
      rightPaneReads: slots,
      diffPace: { sliceMs: 0, atYield: () => { if (++yields === 2) box.a!.close(PEER_CLOSE.done, "requester gone"); } },
    });
    box.a = side.a;
    try {
      expect(await rawReply(side.a).catch((err: Error) => err)).toBeInstanceOf(Error);
      await waitFor(() => slots.size === 0, { message: "the slot released" });
      // The check after the second yield stopped it: no third.
      expect(yields).toBe(2);
      expect(side.written).toEqual([]);
    } finally { await side.close(); }
  });
});

describe("the agent-diff request's base", () => {
  test.each([
    ["missing", {}],
    ["null", { base: null }],
    ["a number", { base: 7 }],
    ["an unknown value", { base: "both" }],
    ["an inherited name", { base: "constructor" }],
    ["a ref", { base: "agent/mgr" }],
    ["a different case", { base: "Main" }],
  ] as const)("a base that is %s is refused before anything is captured", async (_name, base) => {
    let captures = 0;
    const side = serve({ captureDiff: async () => { captures++; throw new Error("captured"); } });
    try {
      expect(decode(await rawRequest(side.a, { op: "agent-diff", repo: "app", id: "worker", ...base }))).toEqual({ op: "error", reason: "Unknown diff base" });
      expect(captures).toBe(0);
    } finally { await side.close(); }
  });

  test.each([
    ["no repo", { id: "worker" }], ["no id", { repo: "app" }], ["a numeric id", { repo: "app", id: 7 }],
  ] as const)("a request with %s is refused before its base is read", async (_name, target) => {
    const side = serve({ captureDiff: async () => { throw new Error("captured"); } });
    try {
      expect(decode(await rawRequest(side.a, { op: "agent-diff", base: "manager", ...target }))).toEqual({ op: "error", reason: "Malformed agent-diff request" });
    } finally { await side.close(); }
  });

  test("the dialer sends the base it was given", async () => {
    const requests: unknown[] = [];
    const side = serve({ captureDiff: async (repo, id, base) => {
      requests.push({ repo, id, base });
      return { base: "a".repeat(40), patch: Buffer.from("p"), manager: base === "manager" ? { ref: "agent/mgr", patch: Buffer.alloc(0) } : null };
    } });
    try {
      for (const base of ["main", "manager"] as AgentDiffBase[]) await requestAgentDiff(side.a, "app", "worker", base);
      expect(requests).toEqual([{ repo: "app", id: "worker", base: "main" }, { repo: "app", id: "worker", base: "manager" }]);
    } finally { await side.close(); }
  });

  test("a capture whose shape is not its base's is refused rather than sent", async () => {
    const side = serve({ captureDiff: async (_repo, _id, base) => ({
      base: "a".repeat(40), patch: Buffer.from("p"), manager: base === "main" ? { ref: "agent/mgr", patch: Buffer.from("m") } : null,
    }) });
    try {
      for (const base of ["main", "manager"] as const) {
        await expect(requestAgentDiff(side.a, "app", "worker", base)).rejects.toThrow(new PeerErrorReply("Agent diff capture failed"));
      }
    } finally { await side.close(); }
  });
});

describe("the agent-diff reply's parser", () => {
  const sha = (body: Uint8Array) => createHash("sha256").update(body).digest("hex");
  const PATCH = Buffer.from("worktree patch");
  const MANAGER = Buffer.from("manager patch");
  const good = { op: "agent-diff", base: "a".repeat(40), size: PATCH.length, sha256: sha(PATCH) };
  const goodManager = { ref: "agent/mgr", size: MANAGER.length, sha256: sha(MANAGER) };

  /** A's request for `base`, answered by B with `header` and `bodies`, then FIN. */
  async function answered(base: AgentDiffBase, header: object, bodies: Uint8Array[]): Promise<AgentDiff> {
    const { a, b } = createMemoryLink(ID_A, ID_B);
    try {
      const pending = requestAgentDiff(a, "app", "worker", base);
      const stream = await b.acceptBi();
      expect(JSON.parse(new TextDecoder().decode(await stream.readToEnd(4096)))).toEqual({ op: "agent-diff", repo: "app", id: "worker", base });
      // The dialer may stop reading at a bad header: the rest of the write is then not its business.
      await stream.writeAll(Buffer.concat([encodeFrameHeader(header), ...bodies])).catch(() => {});
      await stream.finish().catch(() => {});
      return await pending;
    } finally { a.close(0, "done"); }
  }

  test("a manager reply carries both bodies, each checked, either one empty", async () => {
    expect(await answered("manager", { ...good, manager: goodManager }, [PATCH, MANAGER]))
      .toEqual({ base: good.base, patch: PATCH, manager: { ref: "agent/mgr", patch: MANAGER } });
    const empty = Buffer.alloc(0);
    expect(await answered("manager", { ...good, size: 0, sha256: sha(empty), manager: { ...goodManager, size: 0, sha256: sha(empty) } }, []))
      .toEqual({ base: good.base, patch: empty, manager: { ref: "agent/mgr", patch: empty } });
    expect(await answered("main", { ...good, manager: null }, [PATCH])).toEqual({ base: good.base, patch: PATCH, manager: null });
  });

  test.each([
    ["a main reply without manager", "main", { ...good }],
    ["a main reply with a manager", "main", { ...good, manager: goodManager }],
    ["an empty main patch", "main", { ...good, size: 0, manager: null }],
    ["a manager reply with a null manager", "manager", { ...good, manager: null }],
    ["a manager reply without manager", "manager", { ...good }],
    ["a ref outside agent/", "manager", { ...good, manager: { ...goodManager, ref: "main" } }],
    ["a ref with a path", "manager", { ...good, manager: { ...goodManager, ref: "agent/../../main" } }],
    ["a ref with a dash option", "manager", { ...good, manager: { ...goodManager, ref: "--output=/tmp/x" } }],
    ["an empty agent id", "manager", { ...good, manager: { ...goodManager, ref: "agent/" } }],
    ["a ref past its cap", "manager", { ...good, manager: { ...goodManager, ref: `agent/${"m".repeat(MAX_MANAGER_REF_CHARS)}` } }],
    ["a numeric ref", "manager", { ...good, manager: { ...goodManager, ref: 7 } }],
    ["a negative manager size", "manager", { ...good, manager: { ...goodManager, size: -1 } }],
    ["a fractional manager size", "manager", { ...good, manager: { ...goodManager, size: 1.5 } }],
    ["a manager size past 64 MiB", "manager", { ...good, manager: { ...goodManager, size: MAX_AGENT_DIFF_BYTES + 1 } }],
    ["a manager size that is a string", "manager", { ...good, manager: { ...goodManager, size: "13" } }],
    ["a short manager sha", "manager", { ...good, manager: { ...goodManager, sha256: "0".repeat(63) } }],
    ["a manager sha in capitals", "manager", { ...good, manager: { ...goodManager, sha256: sha(MANAGER).toUpperCase() } }],
    ["a manager that is an array", "manager", { ...good, manager: [goodManager] }],
    ["a patch size past 64 MiB", "manager", { ...good, size: MAX_AGENT_DIFF_BYTES + 1, manager: goodManager }],
    ["a short base", "manager", { ...good, base: "a".repeat(39), manager: goodManager }],
    ["another op", "manager", { ...good, op: "watch-log", manager: goodManager }],
  ] as const)("%s is a malformed header", async (_name, base, header) => {
    await expect(answered(base, header, [PATCH, MANAGER])).rejects.toThrow("Malformed agent-diff header");
  });

  test("a manager body whose SHA-256 does not match is refused, and so is a worktree body's", async () => {
    await expect(answered("manager", { ...good, manager: { ...goodManager, sha256: sha(PATCH) } }, [PATCH, MANAGER]))
      .rejects.toThrow("Manager branch diff hash mismatch");
    await expect(answered("manager", { ...good, sha256: sha(MANAGER), manager: goodManager }, [PATCH, MANAGER]))
      .rejects.toThrow("Agent diff hash mismatch");
  });

  test("a manager body cut short, or trailing bytes after it, fails the reply", async () => {
    await expect(answered("manager", { ...good, manager: goodManager }, [PATCH, MANAGER.subarray(0, 4)])).rejects.toThrow("Early EOF");
    await expect(answered("manager", { ...good, manager: goodManager }, [PATCH, MANAGER, Uint8Array.of(1)])).rejects.toThrow("Trailing data");
  });

  test.each([[1, "hash mismatch"], [MAX_AGENT_DIFF_BYTES + 1, "Malformed agent-diff header"]] as const)(
    "rejects an invalid framed patch (declared size %i)", async (size, reason) => {
      await expect(answered("main", { op: "agent-diff", base: "a".repeat(40), size, sha256: "0".repeat(64), manager: null }, [Uint8Array.of(0)]))
        .rejects.toThrow(reason);
    });

  test("a busy refusal is a busy reply; any other refusal an error reply", async () => {
    const { a, b } = createMemoryLink(ID_A, ID_B);
    try {
      for (const [reason, kind] of [["busy, try again", PeerBusyReply], ["Agent not found", PeerErrorReply]] as const) {
        const pending = requestAgentDiff(a, "app", "worker", "manager");
        const stream = await b.acceptBi();
        await stream.readToEnd(4096);
        await stream.writeAll(new TextEncoder().encode(JSON.stringify({ op: "error", reason })));
        await stream.finish();
        const err = await pending.catch((e: unknown) => e);
        expect(err).toBeInstanceOf(kind);
        expect((err as Error).message).toBe(reason);
        if (kind === PeerErrorReply) expect(err).not.toBeInstanceOf(PeerBusyReply);
      }
    } finally { a.close(0, "done"); }
  });
});

test("startup keeps a seven-day-old diff copy and removes an eight-day-old copy", async () => {
  const staging = join(root, "staging");
  const area = await stagingArea(staging, "diffs");
  const copy = await mkdtemp(join(area, "copy-"));
  const created = (await lstat(copy)).birthtimeMs;
  const day = 24 * 60 * 60 * 1000;
  await sweepDiffCopies(staging, created + 7 * day);
  expect(existsSync(copy)).toBe(true);
  await sweepDiffCopies(staging, created + 8 * day);
  expect(existsSync(copy)).toBe(false);
});
