import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { lstat, mkdir, mkdtemp, open, readFile, readlink, realpath, rm, symlink, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { findRetiredAgentArchives } from "../agent-lifecycle";
import type { Agent } from "../agents";
import { encodeClaudeProjectPath } from "../claude-project-name";
import type { IbCommandResult } from "../ib-commands";
import type { RepoEntry } from "../registry";
import * as runtimeNames from "../runtime-names";
import { exportForMove, importMovedAgent, MOVE_IMPORT_OP, packArchive, receiveMoveImport, unpackArchive, type MoveAgentDeps } from "./move-agent";
import { PEER_CLOSE, PeerErrorReply, requestMoveExport, requestMoveImport, serveTrustedConnection } from "./peer-link";
import { createFakeClock, createMemoryLink } from "./test-pair-transport";
import { incomingCommitsRef, type RunCommand } from "./move-commits";

// Each test runs dozens of git commands: on a loaded machine that takes longer than bun's 5 s default.
setDefaultTimeout(30_000);

const run: RunCommand = async (cmd, signal) => {
  signal?.throwIfAborted();
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, exitCode };
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await run(["git", "-C", cwd, ...args]);
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}
const commit = (cwd: string, message: string) =>
  git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", message);

const SESSION = "11111111-2222-4333-8444-555555555555";
const KEY = "20261217-101500-worker-1";

/**
 * Two machines' copies of repo `app`: the source has main 0..2 and agent
 * worker-1's branch with two commits; the target is a clone at main 1.
 */
async function machines(dir: string) {
  const source = join(dir, "source", "app");
  await run(["git", "init", "-q", "-b", "main", source]);
  const main: string[] = [];
  for (let n = 0; n < 3; n++) { await commit(source, `main ${n}`); main.push(await git(source, "rev-parse", "HEAD")); }
  const target = join(dir, "target", "app");
  await run(["git", "clone", "-q", "--no-local", source, target]);
  await git(target, "reset", "-q", "--hard", main[1]!);
  await git(target, "remote", "remove", "origin");
  await git(target, "reflog", "expire", "--expire=now", "--all");
  await git(target, "gc", "-q", "--prune=now");
  await git(source, "checkout", "-q", "-b", "agent/worker-1");
  await commit(source, "agent 1");
  await commit(source, "agent 2");
  const head = await git(source, "rev-parse", "HEAD");
  await git(source, "checkout", "-q", "main");
  return { source: await realpath(source), target: await realpath(target), main, head };
}

const agentMeta = (repoPath: string) => ({
  id: "worker-1", session_id: SESSION, tmux_session: "itsybitsy-rid-a-worker-1", queue_key: "laptop-a/app/worker-1",
  prompt: "work", manager: "boss", created: "2026-12-17T10:00:00Z", created_epoch: 1, worktree: true, worker: true,
  model: "claude:opus", claude_pid: "4242", agentType: "worker", sandbox: { enabled: true, rawAllow: [`${repoPath}/x`], domains: [] },
  paths: { allowRead: [repoPath], allowWrite: [], deny: [] }, sandbox_proxy_port: 9999, watchdog_pid: 77,
});

interface Fixture { deps: MoveAgentDeps; calls: { retired: string[]; rehired: Array<{ id: string; opts: unknown }>; notes: string[] } }

/** One machine's deps over its copy of `app`. `retire` builds a retirement archive as `ib retire` does. */
function depsFor(repoPath: string, machine: string, claudeHome: string, rehire?: (id: string, opts: { repoPath: string; archiveKey: string }) => Promise<IbCommandResult>): Fixture {
  const calls: Fixture["calls"] = { retired: [], rehired: [], notes: [] };
  const deps: MoveAgentDeps = {
    listRepos: async () => [{ path: repoPath, name: "app" } as RepoEntry],
    resolveAgent: async id => ({ agent: id === "worker-1" ? { id, repoPath, meta: agentMeta(repoPath) } as unknown as Agent : null }),
    run,
    retire: async agent => {
      calls.retired.push(agent.id);
      const archive = join(runtimeNames.archiveDir(repoPath), KEY);
      await mkdir(join(archive, "untracked", "notes"), { recursive: true });
      const gitHead = await git(repoPath, "rev-parse", "agent/worker-1");
      await git(repoPath, "update-ref", runtimeNames.retiredHeadRef(KEY), gitHead);
      await writeFile(join(archive, "meta.json"), JSON.stringify(agentMeta(repoPath)));
      await writeFile(join(archive, "retirement.json"), JSON.stringify({
        version: 1, agentId: "worker-1", retiredAt: "2026-12-17T10:15:00Z", repoPath, archiveKey: KEY, worktree: true,
        gitHead, headRef: runtimeNames.retiredHeadRef(KEY), untrackedFiles: ["notes/todo.txt", "notes/link"], prunedTeams: [],
      }));
      await writeFile(join(archive, "worktree.patch"), "");
      await writeFile(join(archive, "untracked", "notes", "todo.txt"), "todo\n");
      await symlink("todo.txt", join(archive, "untracked", "notes", "link"));
      await writeFile(join(archive, "transcript.jsonl"), `{"sessionId":"${SESSION}"}\n`);
      await writeFile(join(archive, "start.sh"), "#!/bin/sh\n", { mode: 0o755 });
      return { ok: true, exitCode: 0, stdout: "", stderr: "" };
    },
    rehire: rehire ?? (async (id, opts) => { calls.rehired.push({ id, opts }); return { ok: true, exitCode: 0, stdout: `Rehired agent: ${id}`, stderr: "" }; }),
    findArchives: findRetiredAgentArchives,
    machineName: async () => machine,
    repoId: async () => machine === "laptop-a" ? "rid-a" : "rid-b",
    derivePolicy: async (_type, repo) => ({ sandbox: { enabled: true, rawAllow: [`${repo}/x`], domains: [] }, paths: { allowRead: [repo], allowWrite: [], deny: [] }, warnings: [] }),
    claudeHome: () => claudeHome,
    notify: async (_id, _repo, text) => { calls.notes.push(text); },
  };
  return { deps, calls };
}

describe("packing an archive", () => {
  test("a pack round-trips files, modes and symlinks, and an unsafe path is refused before anything is written", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-pack-")));
    try {
      const archive = join(dir, "archive");
      await mkdir(join(archive, "untracked", "a"), { recursive: true });
      await writeFile(join(archive, "meta.json"), "{}");
      await writeFile(join(archive, "start.sh"), "#!/bin/sh\n", { mode: 0o755 });
      await writeFile(join(archive, "untracked", "a", "b.txt"), "b");
      await symlink("b.txt", join(archive, "untracked", "a", "link"));
      await writeFile(join(dir, "bundle"), "BUNDLE");
      const about = { agentId: "worker-1", archiveKey: KEY, from: { machine: "laptop-a", worktree: "/a/repo" } };
      await packArchive(archive, join(dir, "bundle"), about, join(dir, "pack"));
      const header = await unpackArchive(join(dir, "pack"), join(dir, "out"), join(dir, "out-bundle"));
      expect(header.from).toEqual(about.from);
      expect(await readFile(join(dir, "out", "untracked", "a", "b.txt"), "utf8")).toBe("b");
      expect(await readlink(join(dir, "out", "untracked", "a", "link"))).toBe("b.txt");
      expect(((await lstat(join(dir, "out", "start.sh"))).mode & 0o111) !== 0).toBe(true);
      expect(await readFile(join(dir, "out-bundle"), "utf8")).toBe("BUNDLE");
      // A path that climbs out, or one below a symlink, is refused.
      for (const [path, links] of [["../evil", []], ["link/below", [{ path: "link", target: "/etc" }]]] as const) {
        const header = Buffer.from(JSON.stringify({ version: 1, agentId: "worker-1", archiveKey: KEY, from: about.from,
          files: [{ path, size: 1, executable: false }], symlinks: links, bundle: 0 }));
        const length = Buffer.alloc(4);
        length.writeUInt32BE(header.length);
        await writeFile(join(dir, "bad"), Buffer.concat([length, header, Buffer.from("x")]));
        await expect(unpackArchive(join(dir, "bad"), join(dir, "bad-out"), join(dir, "bad-bundle"))).rejects.toThrow("Malformed move pack");
        expect(await lstat(join(dir, "bad-out")).then(() => true, () => false)).toBe(false);
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe("moving an agent", () => {
  test("the agent's machine retires and packs it; the other places it, rewrites what names the first, and rehires it", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-agent-")));
    try {
      const { source, target, main, head } = await machines(dir);
      const claudeA = join(dir, "claude-a");
      const claudeB = join(dir, "claude-b");
      const a = depsFor(source, "laptop-a", claudeA);
      const b = depsFor(target, "laptop-b", claudeB);
      // A carry left the commits under the hidden ref: the move's branch takes over from it.
      await git(target, "fetch", "-q", source, `+refs/heads/agent/worker-1:${incomingCommitsRef("worker-1")}`);
      const exported = await exportForMove({ repo: "app", id: "worker-1", shared: main[1]! }, a.deps);
      try {
        expect(a.calls.retired).toEqual(["worker-1"]);
        const imported = await importMovedAgent(exported.file, { repo: "APP", id: "worker-1", archiveKey: KEY, shared: main[1]! }, b.deps);
        expect(imported).toEqual({ message: "Rehired agent: worker-1", resumed: true, warnings: [] });
      } finally { await exported.cleanup(); }
      expect(b.calls.rehired).toEqual([{ id: "worker-1", opts: { repoPath: target, archiveKey: KEY } }]);
      const archive = join(runtimeNames.archiveDir(target), KEY);
      const meta = JSON.parse(await readFile(join(archive, "meta.json"), "utf8"));
      const transcript = join(claudeB, "projects", encodeClaudeProjectPath(join(target, ".itsybitsy", "agents", "worker-1", "repo")), `${SESSION}.jsonl`);
      expect(meta).toMatchObject({
        tmux_session: runtimeNames.tmuxSessionName("rid-b", "worker-1"), queue_key: "laptop-b/app/worker-1", manager: null, claude_pid: "",
        sandbox: { enabled: true, rawAllow: [`${target}/x`], domains: [] }, paths: { allowRead: [target], allowWrite: [], deny: [] },
        transcript: { sessionId: SESSION, path: transcript },
      });
      for (const gone of ["sandbox_proxy_port", "watchdog_pid"]) expect(meta).not.toHaveProperty(gone);
      expect(JSON.parse(await readFile(join(archive, "retirement.json"), "utf8"))).toMatchObject({ repoPath: target, headRef: runtimeNames.retiredHeadRef(KEY) });
      expect(await git(target, "rev-parse", runtimeNames.retiredHeadRef(KEY))).toBe(head);
      expect(await readFile(transcript, "utf8")).toBe(`{"sessionId":"${SESSION}"}\n`);
      expect(await readlink(join(archive, "untracked", "notes", "link"))).toBe("todo.txt");
      expect((await run(["git", "-C", target, "rev-parse", "--verify", "--quiet", incomingCommitsRef("worker-1")])).exitCode).not.toBe(0);
      expect(b.calls.notes).toEqual([
        `You were moved from laptop-a to laptop-b. Your worktree is now ${join(target, ".itsybitsy", "agents", "worker-1", "repo")} ` +
        `(it was ${join(source, ".itsybitsy", "agents", "worker-1", "repo")}): paths under the old worktree in earlier messages are under the new one now.`,
      ]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("a rehire that fails leaves nothing behind on the receiving machine", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-agent-")));
    try {
      const { source, target, main } = await machines(dir);
      const claudeB = join(dir, "claude-b");
      const a = depsFor(source, "laptop-a", join(dir, "claude-a"));
      const b = depsFor(target, "laptop-b", claudeB, async () => ({ ok: false, exitCode: 1, stdout: "", stderr: "Branch already exists: agent/worker-1" }));
      const exported = await exportForMove({ repo: "app", id: "worker-1", shared: main[1]! }, a.deps);
      try {
        await expect(importMovedAgent(exported.file, { repo: "app", id: "worker-1", archiveKey: KEY, shared: main[1]! }, b.deps))
          .rejects.toThrow("Could not rehire worker-1 here: Branch already exists: agent/worker-1");
      } finally { await exported.cleanup(); }
      expect(await lstat(join(runtimeNames.archiveDir(target), KEY)).then(() => true, () => false)).toBe(false);
      expect((await run(["git", "-C", target, "rev-parse", "--verify", "--quiet", runtimeNames.retiredHeadRef(KEY)])).exitCode).not.toBe(0);
      const transcript = join(claudeB, "projects", encodeClaudeProjectPath(join(target, ".itsybitsy", "agents", "worker-1", "repo")), `${SESSION}.jsonl`);
      expect(await lstat(transcript).then(() => true, () => false)).toBe(false);
      // The agent's machine can restore it from its own archive.
      expect((await exported.restore()).ok).toBe(true);
      expect(a.calls.rehired).toEqual([{ id: "worker-1", opts: { repoPath: source, archiveKey: KEY } }]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("an export that fails after the retirement rehires the agent where it was", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-agent-")));
    try {
      const { source } = await machines(dir);
      const a = depsFor(source, "laptop-a", join(dir, "claude-a"));
      // A shared commit the agent's history does not have: the bundle cannot be built.
      await expect(exportForMove({ repo: "app", id: "worker-1", shared: "e".repeat(40) }, a.deps))
        .rejects.toThrow(`Commit eeeeeeeeee is not in the history of ${runtimeNames.retiredHeadRef(KEY)}; worker-1 was rehired where it was`);
      expect(a.calls.rehired).toEqual([{ id: "worker-1", opts: { repoPath: source, archiveKey: KEY } }]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe("moving an agent over the trusted link", () => {
  const ID_A = "a1".repeat(32);
  const ID_B = "b2".repeat(32);

  /** B serves the trusted ALPN with move deps over its copy of `app`. */
  function serve(fixture: Fixture) {
    const link = createMemoryLink(ID_A, ID_B);
    const clock = createFakeClock();
    const logs: string[] = [];
    const done = serveTrustedConnection(link.b, {
      setTimer: clock.setTimer, now: clock.now, peerName: async () => "Alice",
      snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }),
      receiveMoveImport: (header, body, options, stillPaired, received, phaseDone) =>
        receiveMoveImport(header, body, options, stillPaired, fixture.deps, received, phaseDone),
      exportForMove: (request, signal) => exportForMove(request, fixture.deps, signal),
      log: line => logs.push(line),
    });
    return { link, clock, logs, done };
  }

  test("a pushed pack is imported and the agent rehired on the receiving machine", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-agent-link-")));
    const { source, target, main } = await machines(dir);
    const a = depsFor(source, "laptop-a", join(dir, "claude-a"));
    const b = depsFor(target, "laptop-b", join(dir, "claude-b"));
    const side = serve(b);
    try {
      const exported = await exportForMove({ repo: "app", id: "worker-1", shared: main[1]! }, a.deps);
      try {
        const moved = await requestMoveImport(side.link.a, {
          op: MOVE_IMPORT_OP, repo: "app", id: "worker-1", shared: main[1]!, archiveKey: KEY, size: exported.size, sha256: exported.sha256,
        }, exported.dir, "laptop-b", side.clock.setTimer);
        expect(moved).toEqual({ message: "Rehired agent: worker-1", resumed: true, warnings: [] });
      } finally { await exported.cleanup(); }
      expect(b.calls.rehired).toEqual([{ id: "worker-1", opts: { repoPath: target, archiveKey: KEY } }]);
      expect(side.logs).toContain("peer link: Alice moved worker-1 here, into app");
    } finally {
      side.link.a.close(PEER_CLOSE.done, "done");
      await side.done;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a fetched pack is the paired machine's agent, retired there and streamed here", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-agent-link-")));
    const { source, target, main } = await machines(dir);
    const a = depsFor(target, "laptop-a", join(dir, "claude-a"));
    const b = depsFor(source, "laptop-b", join(dir, "claude-b"));
    // B has the agent this time; A pulls it.
    const side = serve(b);
    try {
      const pack = join(dir, "pulled");
      const handle = await open(pack, "wx");
      let fetched: { archiveKey: string; size: number };
      try {
        fetched = await requestMoveExport(side.link.a, { repo: "app", id: "worker-1", shared: main[1]! },
          chunk => handle.write(chunk).then(() => {}), "laptop-b", side.clock.setTimer);
      } finally { await handle.close(); }
      expect(fetched.archiveKey).toBe(KEY);
      expect(b.calls.retired).toEqual(["worker-1"]);
      const moved = await importMovedAgent(pack, { repo: "app", id: "worker-1", archiveKey: KEY, shared: main[1]! }, a.deps);
      expect(moved.resumed).toBe(true);
      expect(a.calls.rehired).toEqual([{ id: "worker-1", opts: { repoPath: target, archiveKey: KEY } }]);
      // An agent it does not have is refused before anything is retired.
      await expect(requestMoveExport(side.link.a, { repo: "app", id: "worker-2", shared: main[1]! }, async () => {}, "laptop-b", side.clock.setTimer))
        .rejects.toThrow(new PeerErrorReply("Agent not found: worker-2"));
    } finally {
      side.link.a.close(PEER_CLOSE.done, "done");
      await side.done;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a machine whose ib has no moves is named as such, in both directions", async () => {
    const link = createMemoryLink(ID_A, ID_B);
    const clock = createFakeClock();
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-agent-link-")));
    try {
      await writeFile(join(dir, "0"), "pack");
      const pushed = requestMoveImport(link.a, { op: MOVE_IMPORT_OP, repo: "app", id: "worker-1", shared: "c".repeat(40), archiveKey: KEY, size: 4, sha256: "0".repeat(64) },
        dir, "laptop-b", clock.setTimer).catch((err: Error) => err);
      const far = await link.b.acceptBi();
      await far.writeAll(new TextEncoder().encode(JSON.stringify({ op: "error", reason: "Malformed frame header" })));
      await far.finish();
      expect(await pushed).toEqual(new PeerErrorReply("laptop-b runs an ib without moves; update ib there"));
      const fetched = requestMoveExport(link.a, { repo: "app", id: "worker-1", shared: "c".repeat(40) }, async () => {}, "laptop-b", clock.setTimer)
        .catch((err: Error) => err);
      const farFetch = await link.b.acceptBi();
      await farFetch.readToEnd(4096);
      await farFetch.writeAll(new TextEncoder().encode(JSON.stringify({ op: "error", reason: 'unknown op "move-export"' })));
      await farFetch.finish();
      expect(await fetched).toEqual(new PeerErrorReply("laptop-b runs an ib without moves; update ib there"));
    } finally {
      link.a.close(PEER_CLOSE.done, "done");
      await rm(dir, { recursive: true, force: true });
    }
  });
});
