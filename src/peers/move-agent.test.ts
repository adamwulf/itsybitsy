import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readdir, readFile, readlink, realpath, rm, symlink, utimes, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { findRetiredAgentArchives } from "../agent-lifecycle";
import type { Agent } from "../agents";
import { encodeClaudeProjectPath } from "../claude-project-name";
import type { IbCommandResult } from "../ib-commands";
import type { RepoEntry } from "../registry";
import * as runtimeNames from "../runtime-names";
import { waitFor } from "../test-utils";
import {
  exportForMove, readWorktreeProblems, uncarriedWork, importMovedAgent, MOVE_HEARTBEAT_MS, MOVE_IMPORT_OP, packArchive, receiveMoveImport, restoreMoved, unpackArchive,
  type MoveAgentDeps,
} from "./move-agent";
import { PEER_CLOSE, PeerErrorReply, requestMoveExport, requestMoveImport, requestMoveRestore, requestMoveSettled, serveTrustedConnection } from "./peer-link";
import { createFakeClock, createMemoryLink } from "./test-pair-transport";
import { incomingCommitsRef, type RunCommand } from "./move-commits";
import { bundleScratch } from "./move-bundle";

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
/** The session a /clear started: the archive keeps its transcript, a rehire resumes {@link SESSION}. */
const NEWER = "99999999-2222-4333-8444-555555555555";
const KEY = "20261217-101500-worker-1";
/** What the resumed session's transcript holds on the agent's machine. */
const CONVERSATION = `{"sessionId":"${SESSION}","n":1}\n`;
const isLocalKey = expect.stringMatching(/^\d{8}-\d{6}-worker-1$/);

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
  spawned_by: { agent_id: "boss", repo_path: repoPath }, transcript: { sessionId: NEWER, path: "/elsewhere" },
});

/** Where Claude keeps session `id` for worker-1's worktree in `repoPath`. */
const transcriptPath = (claudeHome: string, repoPath: string, id = SESSION) =>
  join(claudeHome, "projects", encodeClaudeProjectPath(join(repoPath, ".itsybitsy", "agents", "worker-1", "repo")), `${id}.jsonl`);

interface Fixture {
  deps: MoveAgentDeps;
  calls: { steps: string[]; rehired: Array<{ id: string; opts: { repoPath: string; archiveKey: string; resume: boolean } }>; notes: string[] };
}

interface FixtureOptions {
  rehire?: (id: string, opts: { repoPath: string; archiveKey: string; resume: boolean }) => Promise<IbCommandResult>;
  /** What a retirement would not carry from the worktree (nothing by default; null: git could not say). */
  uncarried?: string[] | null;
  /** Called while the worktree is checked, after the stop. */
  onWorktreeCheck?: () => void;
  /** Problems the source half of the check finds right before the move. */
  problems?: string[];
  /** A retirement that fails before choosing its archive, or after publishing it (its folder left behind with `folderLeft`). */
  retireFails?: "before" | "after";
  folderLeft?: boolean;
  /** Whether the agent's tmux session is there before the move (true by default), and after a pause that failed. */
  running?: boolean;
  pauseFails?: { running: boolean };
  /** Waited on by the retirement, once it starts. */
  retireGate?: Promise<void>;
}

/**
 * One machine's deps over its copy of `app`, its agent worker-1 running.
 * `retire` builds a retirement archive as `ib retire` does; the agent's
 * Claude session is on this machine.
 */
async function depsFor(repoPath: string, machine: string, claudeHome: string, options: FixtureOptions = {}): Promise<Fixture> {
  const calls: Fixture["calls"] = { steps: [], rehired: [], notes: [] };
  let paused = false;
  const sessionFile = transcriptPath(claudeHome, repoPath);
  await mkdir(dirname(sessionFile), { recursive: true });
  await writeFile(sessionFile, CONVERSATION);
  const deps: MoveAgentDeps = {
    listRepos: async () => [{ path: repoPath, name: "app" } as RepoEntry],
    resolveAgent: async id => ({ agent: id === "worker-1" ? { id, repoPath, state: "running", meta: agentMeta(repoPath) } as unknown as Agent : null }),
    run,
    checkSource: async () => ({ problems: options.problems ?? [], warnings: [] }),
    isRunning: async () => paused ? options.pauseFails?.running ?? false : options.running ?? true,
    capturePane: async agent => { calls.steps.push(`capture ${agent.id}`); },
    pause: async agent => {
      calls.steps.push(`pause ${agent.id}`);
      paused = true;
      return options.pauseFails ? { ok: false, exitCode: 1, stdout: "", stderr: "Watchdog did not stop" } : { ok: true, exitCode: 0, stdout: "", stderr: "" };
    },
    resume: async agent => { calls.steps.push(`resume ${agent.id}`); return { ok: true, exitCode: 0, stdout: "", stderr: "" }; },
    findTranscript: async (meta, checkout) => {
      const path = join(claudeHome, "projects", encodeClaudeProjectPath(checkout), `${meta.session_id}.jsonl`);
      return await lstat(path).then(() => path, () => undefined);
    },
    retire: async agent => {
      calls.steps.push(`retire ${agent.id}`);
      await options.retireGate;
      if (options.retireFails === "before") return { result: { ok: false, exitCode: 1, stdout: "", stderr: "Could not prepare retirement: disk full" }, archiveKey: null };
      // Another retirement's archive (a scheduled agent's auto-retire, say): never this move's.
      await mkdir(join(runtimeNames.archiveDir(repoPath), "20991231-235959-worker-1"), { recursive: true });
      const archive = join(runtimeNames.archiveDir(repoPath), KEY);
      await mkdir(join(archive, "untracked", "notes"), { recursive: true });
      const gitHead = await git(repoPath, "rev-parse", "agent/worker-1");
      await git(repoPath, "update-ref", runtimeNames.retiredHeadRef(KEY), gitHead);
      await writeFile(join(archive, "meta.json"), JSON.stringify(agentMeta(repoPath)));
      await writeFile(join(archive, "retirement.json"), JSON.stringify({
        version: 1, agentId: "worker-1", retiredAt: "2026-12-17T10:15:00Z", repoPath, archiveKey: KEY, worktree: true,
        gitHead, headRef: runtimeNames.retiredHeadRef(KEY), untrackedFiles: ["notes/todo.txt", "notes/link"],
        prunedTeams: [{ team: "crew", id: "worker-1" }],
      }));
      await writeFile(join(archive, "worktree.patch"), "");
      await writeFile(join(archive, "untracked", "notes", "todo.txt"), "todo\n", { mode: 0o600 });
      await chmod(join(archive, "untracked", "notes", "todo.txt"), 0o600);
      await symlink("todo.txt", join(archive, "untracked", "notes", "link"));
      // After /clear the archive keeps the newer session's transcript.
      await writeFile(join(archive, "transcript.jsonl"), `{"sessionId":"${NEWER}"}\n`);
      await writeFile(join(archive, "start.sh"), "#!/bin/sh\n", { mode: 0o755 });
      if (options.retireFails === "after") {
        if (options.folderLeft) {
          await mkdir(runtimeNames.agentDir(repoPath, "worker-1"), { recursive: true });
          await writeFile(join(runtimeNames.agentDir(repoPath, "worker-1"), "meta.json"), "{}");
        }
        return { result: { ok: false, exitCode: 1, stdout: "", stderr: "Could not retire agent 'worker-1'\nseal cleanup failed" }, archiveKey: KEY };
      }
      return { result: { ok: true, exitCode: 0, stdout: "", stderr: "" }, archiveKey: KEY };
    },
    rehire: async (id, opts) => {
      calls.rehired.push({ id, opts });
      calls.steps.push(`rehire ${id}`);
      if (options.rehire) return options.rehire(id, opts);
      return { ok: true, exitCode: 0, stdout: opts.resume ? `Rehired agent: ${id}` : `Reconstructed paused agent '${id}' from ${opts.archiveKey}`, stderr: "" };
    },
    worktreeProblems: async () => { options.onWorktreeCheck?.(); return options.uncarried === undefined ? [] : options.uncarried; },
    findArchives: findRetiredAgentArchives,
    machineName: async () => machine,
    repoId: async () => machine === "laptop-a" ? "rid-a" : "rid-b",
    derivePolicy: async (_type, repo) => ({ sandbox: { enabled: true, rawAllow: [`${repo}/x`], domains: [] }, paths: { allowRead: [repo], allowWrite: [], deny: [] }, warnings: [] }),
    claudeHome: () => claudeHome,
    notify: async (_id, _repo, text) => { calls.notes.push(text); },
  };
  return { deps, calls };
}

/** The one archive of worker-1 that `repoPath` has, other than `except`. */
async function placedArchive(repoPath: string, except?: string): Promise<string> {
  const keys = (await readdir(runtimeNames.archiveDir(repoPath)).catch(() => [] as string[])).filter(key => key !== except);
  expect(keys).toEqual([isLocalKey]);
  return keys[0]!;
}

describe("packing an archive", () => {
  test("a pack round-trips files, their modes and symlinks, and an unsafe path is refused before anything is written", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-pack-")));
    try {
      const archive = join(dir, "archive");
      await mkdir(join(archive, "untracked", "a"), { recursive: true });
      await writeFile(join(archive, "meta.json"), "{}");
      await writeFile(join(archive, "start.sh"), "#!/bin/sh\n");
      await chmod(join(archive, "start.sh"), 0o755);
      await writeFile(join(archive, "untracked", "a", "b.txt"), "b");
      await chmod(join(archive, "untracked", "a", "b.txt"), 0o640);
      await writeFile(join(archive, "transcript.jsonl"), "archived");
      await writeFile(join(dir, "session.jsonl"), "resumed");
      await symlink("b.txt", join(archive, "untracked", "a", "link"));
      await writeFile(join(dir, "bundle"), "BUNDLE");
      const about = { agentId: "worker-1", archiveKey: KEY, from: { machine: "laptop-a", worktree: "/a/repo" }, running: true };
      await packArchive(archive, join(dir, "bundle"), about, join(dir, "pack"), { "transcript.jsonl": join(dir, "session.jsonl") });
      const header = await unpackArchive(join(dir, "pack"), join(dir, "out"), join(dir, "out-bundle"));
      expect(header.from).toEqual(about.from);
      expect(await readFile(join(dir, "out", "untracked", "a", "b.txt"), "utf8")).toBe("b");
      expect(await readlink(join(dir, "out", "untracked", "a", "link"))).toBe("b.txt");
      expect((await lstat(join(dir, "out", "start.sh"))).mode & 0o777).toBe(0o755);
      expect((await lstat(join(dir, "out", "untracked", "a", "b.txt"))).mode & 0o777).toBe(0o640);
      // A replaced entry is packed from its own file.
      expect(await readFile(join(dir, "out", "transcript.jsonl"), "utf8")).toBe("resumed");
      expect(await readFile(join(dir, "out-bundle"), "utf8")).toBe("BUNDLE");
      // A path that climbs out, or one below a symlink, is refused.
      for (const [path, links] of [["../evil", []], ["link/below", [{ path: "link", target: "/etc" }]]] as const) {
        const header = Buffer.from(JSON.stringify({ version: 1, agentId: "worker-1", archiveKey: KEY, from: about.from,
          files: [{ path, size: 1, mode: 0o644 }], symlinks: links, bundle: 0 }));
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
  test("the agent's machine stops, retires and packs it; the other places it, rewrites what names the first, and rehires it", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-agent-")));
    try {
      const { source, target, main, head } = await machines(dir);
      const claudeB = join(dir, "claude-b");
      const a = await depsFor(source, "laptop-a", join(dir, "claude-a"));
      const b = await depsFor(target, "laptop-b", claudeB);
      await rm(transcriptPath(claudeB, target));
      // A carry left the commits under the hidden ref: the move's branch takes over from it.
      await git(target, "fetch", "-q", source, `+refs/heads/agent/worker-1:${incomingCommitsRef("worker-1")}`);
      const exported = await exportForMove({ repo: "app", id: "worker-1", shared: main[1]! }, a.deps);
      try {
        // Stopped first, so nothing it writes misses the snapshot.
        expect(a.calls.steps).toEqual(["capture worker-1", "pause worker-1", "retire worker-1"]);
        const imported = await importMovedAgent(exported.file, { repo: "APP", id: "worker-1", archiveKey: KEY, shared: main[1]! }, b.deps);
        expect(imported).toEqual({ message: "Rehired agent: worker-1", resumed: true, warnings: [] });
      } finally { await exported.cleanup(); }
      // Under a key from this machine's clock: rehire takes the newest key here.
      const key = await placedArchive(target);
      expect(b.calls.rehired).toEqual([{ id: "worker-1", opts: { repoPath: target, archiveKey: key, resume: true } }]);
      const archive = join(runtimeNames.archiveDir(target), key);
      const meta = JSON.parse(await readFile(join(archive, "meta.json"), "utf8"));
      const transcript = transcriptPath(claudeB, target);
      expect(meta).toMatchObject({
        tmux_session: runtimeNames.tmuxSessionName("rid-b", "worker-1"), queue_key: "laptop-b/app/worker-1", manager: null, claude_pid: "",
        sandbox: { enabled: true, rawAllow: [`${target}/x`], domains: [] }, paths: { allowRead: [target], allowWrite: [], deny: [] },
        transcript: { sessionId: SESSION, path: transcript },
      });
      for (const gone of ["sandbox_proxy_port", "watchdog_pid", "spawned_by"]) expect(meta).not.toHaveProperty(gone);
      expect(JSON.parse(await readFile(join(archive, "retirement.json"), "utf8")))
        .toMatchObject({ archiveKey: key, repoPath: target, headRef: runtimeNames.retiredHeadRef(key), prunedTeams: [] });
      expect(await git(target, "rev-parse", runtimeNames.retiredHeadRef(key))).toBe(head);
      // The session a rehire resumes, not the newer one the archive kept after /clear.
      expect(await readFile(transcript, "utf8")).toBe(CONVERSATION);
      expect(await readlink(join(archive, "untracked", "notes", "link"))).toBe("todo.txt");
      expect((await lstat(join(archive, "untracked", "notes", "todo.txt"))).mode & 0o777).toBe(0o600);
      expect((await run(["git", "-C", target, "rev-parse", "--verify", "--quiet", incomingCommitsRef("worker-1")])).exitCode).not.toBe(0);
      expect(b.calls.notes).toEqual([
        `You were moved from laptop-a to laptop-b. Your worktree is now ${join(target, ".itsybitsy", "agents", "worker-1", "repo")} ` +
        `(it was ${join(source, ".itsybitsy", "agents", "worker-1", "repo")}): paths under the old worktree in earlier messages are under the new one now.`,
      ]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("a rehire that fails leaves nothing behind on the receiving machine; one that left it stopped says what starts it", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-agent-")));
    try {
      const { source, target, main } = await machines(dir);
      const claudeB = join(dir, "claude-b");
      const a = await depsFor(source, "laptop-a", join(dir, "claude-a"));
      let answer: IbCommandResult = { ok: false, exitCode: 1, stdout: "", stderr: "Branch already exists: agent/worker-1" };
      const b = await depsFor(target, "laptop-b", claudeB, { rehire: async () => answer });
      await rm(transcriptPath(claudeB, target));
      const exported = await exportForMove({ repo: "app", id: "worker-1", shared: main[1]! }, a.deps);
      try {
        await expect(importMovedAgent(exported.file, { repo: "app", id: "worker-1", archiveKey: KEY, shared: main[1]! }, b.deps))
          .rejects.toThrow("Could not rehire worker-1 here: Branch already exists: agent/worker-1");
        expect(await readdir(runtimeNames.archiveDir(target)).catch(() => [])).toEqual([]);
        expect((await git(target, "for-each-ref", "refs/itsybitsy/retired/"))).toBe("");
        expect(await lstat(transcriptPath(claudeB, target)).then(() => true, () => false)).toBe(false);
        // The agent's machine can restore it from its own archive.
        expect((await exported.restore()).ok).toBe(true);
        expect(a.calls.rehired).toEqual([{ id: "worker-1", opts: { repoPath: source, archiveKey: KEY, resume: true } }]);

        answer = { ok: false, exitCode: 1, stdout: `Reconstructed stopped agent 'worker-1' from x`, stderr: "Re-seal failed: disk full" };
        expect(await importMovedAgent(exported.file, { repo: "app", id: "worker-1", archiveKey: KEY, shared: main[1]! }, b.deps)).toEqual({
          message: "Reconstructed stopped agent 'worker-1' from x", resumed: false,
          stopped: "Re-seal failed: disk full (ib sandbox refresh worker-1, then ib resume worker-1 starts it)", warnings: ["Re-seal failed: disk full"],
        });
      } finally { await exported.cleanup(); }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("an export that fails after the retirement rehires the agent where it was", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-agent-")));
    try {
      const { source } = await machines(dir);
      const a = await depsFor(source, "laptop-a", join(dir, "claude-a"));
      // A shared commit the agent's history does not have: the bundle cannot be built.
      await expect(exportForMove({ repo: "app", id: "worker-1", shared: "e".repeat(40) }, a.deps))
        .rejects.toThrow(`Commit eeeeeeeeee is not in the history of ${runtimeNames.retiredHeadRef(KEY)}; worker-1 was rehired where it was`);
      expect(a.calls.rehired).toEqual([{ id: "worker-1", opts: { repoPath: source, archiveKey: KEY, resume: true } }]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("the check runs again before anything changes; a retirement that fails restores the agent from what it left", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-agent-")));
    try {
      const { source, main } = await machines(dir);
      const wanted = { repo: "app", id: "worker-1", shared: main[1]! };
      // A child spawned since the CLI's check: nothing is stopped.
      const busy = await depsFor(source, "laptop-a", join(dir, "claude-a"), { problems: ["worker-1 manages worker-2: merge, retire or reassign it first"] });
      await expect(exportForMove(wanted, busy.deps)).rejects.toThrow("worker-1 cannot move: worker-1 manages worker-2: merge, retire or reassign it first");
      expect(busy.calls.steps).toEqual([]);
      // Nothing may go ahead (the CLI gone): nothing is stopped either.
      await expect(exportForMove(wanted, busy.deps, { allowed: async () => { throw new Error("Move interrupted"); } })).rejects.toThrow();
      expect(busy.calls.steps).toEqual([]);
      // A retirement that failed before its archive: the stopped agent is resumed.
      const before = await depsFor(source, "laptop-a", join(dir, "claude-a"), { retireFails: "before" });
      await expect(exportForMove(wanted, before.deps)).rejects.toThrow("Could not prepare retirement: disk full; worker-1 was resumed where it was");
      expect(before.calls.steps).toEqual(["capture worker-1", "pause worker-1", "retire worker-1", "resume worker-1"]);
      // One that failed after publishing it: rehired from exactly that archive.
      const after = await depsFor(source, "laptop-a", join(dir, "claude-a"), { retireFails: "after" });
      await expect(exportForMove(wanted, after.deps)).rejects.toThrow("seal cleanup failed; worker-1 was rehired where it was");
      expect(after.calls.rehired).toEqual([{ id: "worker-1", opts: { repoPath: source, archiveKey: KEY, resume: true } }]);
      // A session that is not on this machine: refused before the retirement.
      const lost = await depsFor(source, "laptop-a", join(dir, "claude-lost"));
      await rm(transcriptPath(join(dir, "claude-lost"), source));
      await expect(exportForMove(wanted, lost.deps)).rejects.toThrow("The Claude session of worker-1 was not found on this machine; worker-1 was resumed where it was");
      expect(lost.calls.steps).toEqual(["capture worker-1", "pause worker-1", "resume worker-1"]);
      // A retirement that published its archive but left the agent's folder: rehire cannot restore it until that is gone.
      const left = await depsFor(source, "laptop-a", join(dir, "claude-a"), { retireFails: "after", folderLeft: true });
      await rm(runtimeNames.archiveDir(source), { recursive: true, force: true });
      await expect(exportForMove(wanted, left.deps)).rejects.toThrow(`seal cleanup failed; worker-1 is stopped where it was: its work is in archive ${KEY} there, ` +
        `but its folder ${runtimeNames.agentDir(source, "worker-1")} is still there, and ib rehire worker-1 restores it only once that folder is gone`);
      expect(left.calls.rehired).toEqual([]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("a paused agent stays paused when its move fails; a stop or a cancel that did not finish restores what it can", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-agent-")));
    try {
      const { source, main } = await machines(dir);
      const wanted = { repo: "app", id: "worker-1", shared: main[1]! };
      // Paused before the move: not stopped again, and not started when the move fails.
      const idle = await depsFor(source, "laptop-a", join(dir, "claude-a"), { running: false, retireFails: "before" });
      await expect(exportForMove(wanted, idle.deps)).rejects.toThrow("Could not prepare retirement: disk full; worker-1 is stopped where it was, as it was before");
      expect(idle.calls.steps).toEqual(["retire worker-1"]);
      // A stop that failed with its session gone: resumed. One that left it running: said so.
      const gone = await depsFor(source, "laptop-a", join(dir, "claude-a"), { pauseFails: { running: false } });
      await expect(exportForMove(wanted, gone.deps)).rejects.toThrow("Could not stop worker-1 to move it: Watchdog did not stop; worker-1 was resumed where it was");
      const still = await depsFor(source, "laptop-a", join(dir, "claude-a"), { pauseFails: { running: true } });
      await expect(exportForMove(wanted, still.deps)).rejects.toThrow("Could not stop worker-1 to move it: Watchdog did not stop; worker-1 is still running where it was");
      expect(still.calls.steps).toEqual(["capture worker-1", "pause worker-1"]);
      // The CLI gone while its worktree is checked, after the stop: the check
      // right before the retirement sees it, and it is resumed, nothing retired.
      let gone_ = false;
      const cancelled = await depsFor(source, "laptop-a", join(dir, "claude-a"), { onWorktreeCheck: () => { gone_ = true; } });
      await expect(exportForMove(wanted, cancelled.deps, { allowed: async () => { if (gone_) throw new Error("Move interrupted"); } }))
        .rejects.toThrow("Move interrupted; worker-1 was resumed where it was");
      expect(cancelled.calls.steps).toEqual(["capture worker-1", "pause worker-1", "resume worker-1"]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("a paused agent is rehired paused: where it was when the move fails, and where it goes", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-agent-")));
    try {
      const { source, target, main } = await machines(dir);
      // A failure after the retirement: rehired from its archive without starting it.
      const failing = await depsFor(source, "laptop-a", join(dir, "claude-a"), { running: false });
      await expect(exportForMove({ repo: "app", id: "worker-1", shared: "e".repeat(40) }, failing.deps))
        .rejects.toThrow("worker-1 was rehired where it was, paused as it was");
      expect(failing.calls.rehired).toEqual([{ id: "worker-1", opts: { repoPath: source, archiveKey: KEY, resume: false } }]);
      await rm(runtimeNames.archiveDir(source), { recursive: true, force: true });
      await git(source, "update-ref", "-d", runtimeNames.retiredHeadRef(KEY));
      // A move that lands: paused there too.
      const a = await depsFor(source, "laptop-a", join(dir, "claude-a"), { running: false });
      const b = await depsFor(target, "laptop-b", join(dir, "claude-b"));
      await rm(transcriptPath(join(dir, "claude-b"), target));
      const exported = await exportForMove({ repo: "app", id: "worker-1", shared: main[1]! }, a.deps);
      try {
        expect(exported.running).toBe(false);
        const moved = await importMovedAgent(exported.file, { repo: "app", id: "worker-1", archiveKey: KEY, shared: main[1]! }, b.deps);
        expect(moved).toMatchObject({ resumed: false, paused: true });
        expect(b.calls.rehired[0]!.opts.resume).toBe(false);
        // Restoring it where it was keeps it paused as well.
        expect((await exported.restore()).stdout).toBe(`Reconstructed paused agent 'worker-1' from ${KEY}`);
      } finally { await exported.cleanup(); }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("work a retirement would not carry stops the move after the stop, and the agent is resumed", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-agent-")));
    try {
      const { source, main } = await machines(dir);
      const a = await depsFor(source, "laptop-a", join(dir, "claude-a"), { uncarried: ["a rebase is unfinished in its worktree"] });
      await expect(exportForMove({ repo: "app", id: "worker-1", shared: main[1]! }, a.deps))
        .rejects.toThrow("worker-1 cannot move: a rebase is unfinished in its worktree; worker-1 was resumed where it was");
      expect(a.calls.steps).toEqual(["capture worker-1", "pause worker-1", "resume worker-1"]);
      // The parser: the branch, unmerged files, staged content that differs from the file, and submodules.
      const porcelain = [
        "# branch.oid aaaa", "# branch.head agent/worker-1",
        "1 .M S.M. 160000 160000 160000 aaaa aaaa vendor/lib",
        "1 M. S... 160000 160000 160000 aaaa bbbb vendor/staged",
        "1 .M S... 160000 160000 160000 aaaa aaaa vendor/clean-but-listed",
        "1 .. S... 160000 160000 160000 aaaa aaaa vendor/clean",
        "2 R. S..U 160000 160000 160000 aaaa aaaa R100 vendor/new name", "vendor/old name",
        "1 MM N... 100644 100644 100644 bbbb cccc src/a.ts",
        "1 M. N... 100644 100644 100644 bbbb cccc src/b.ts",
        "u UU N... 100644 100644 100644 100644 aaaa bbbb cccc src/c.ts",
        "? notes.txt", "",
      ].join("\0");
      expect(uncarriedWork(porcelain, "worker-1")).toEqual([
        "it has unmerged files (src/c.ts)",
        "it has staged changes that differ from the files (src/a.ts), which a retirement does not keep: commit or unstage them",
        "a move does not carry changes to submodules (vendor/lib, vendor/staged, vendor/clean-but-listed, vendor/new name): " +
        "commit and push them in the submodule, then commit the new submodule commit in the agent's worktree",
      ]);
      expect(uncarriedWork("# branch.head (detached)\0", "worker-1"))
        .toEqual(["its worktree is on a detached HEAD, not agent/worker-1: a retirement keeps only HEAD"]);

      // Real git: a repo on agent/worker-1 with a submodule cloned from one that has a remote.
      const upstream = join(dir, "upstream");
      await run(["git", "init", "-q", "-b", "main", upstream]);
      await writeFile(join(upstream, "a.txt"), "a\n");
      await git(upstream, "add", "a.txt");
      await commit(upstream, "sub");
      const work = join(dir, "work");
      await run(["git", "init", "-q", "-b", "agent/worker-1", work]);
      await git(work, "-c", "protocol.file.allow=always", "submodule", "add", "-q", upstream, "vendor/lib");
      await writeFile(join(work, "f.txt"), "one\n");
      await git(work, "add", ".");
      await commit(work, "base");
      const problems = () => readWorktreeProblems(run, work, "worker-1");
      expect(await problems()).toEqual([]);
      // An edit inside the submodule.
      await writeFile(join(work, "vendor", "lib", "a.txt"), "changed\n");
      expect((await problems())!.join()).toContain("changes to submodules (vendor/lib)");
      // A commit there, staged in the parent: the pointer alone is a change, and the commit is on no remote.
      await commit(join(work, "vendor", "lib"), "local");
      await git(join(work, "vendor", "lib"), "checkout", "-q", "--", ".");
      await git(work, "add", "vendor/lib");
      expect((await problems())!.join()).toContain("changes to submodules (vendor/lib)");
      // Committed in the parent: nothing in the status, but the commit would leave with the worktree.
      await commit(work, "bump");
      expect(await problems()).toEqual([
        "submodules hold commits no remote has (vendor/lib: on HEAD, a branch or a stash), which leave with the worktree: push or drop them first",
      ]);
      await git(join(work, "vendor", "lib"), "update-ref", "refs/remotes/origin/main", "HEAD");
      expect(await problems()).toEqual([]);
      // Staged content that differs from the file.
      await writeFile(join(work, "f.txt"), "two\n");
      await git(work, "add", "f.txt");
      await writeFile(join(work, "f.txt"), "one\n");
      expect((await problems())!.join()).toContain("staged changes that differ from the files (f.txt)");
      await git(work, "reset", "-q", "--", "f.txt");
      // An unfinished merge, and a detached HEAD (a rebase stops on one).
      await writeFile(join(work, ".git", "MERGE_HEAD"), `${await git(work, "rev-parse", "HEAD")}\n`);
      expect(await problems()).toEqual(["a merge is unfinished in its worktree"]);
      await rm(join(work, ".git", "MERGE_HEAD"));
      await git(work, "checkout", "-q", "--detach");
      expect(await problems()).toEqual(["its worktree is on a detached HEAD, not agent/worker-1: a retirement keeps only HEAD"]);
      await git(work, "checkout", "-q", "agent/worker-1");
      expect(await problems()).toEqual([]);
      const lib = join(work, "vendor", "lib");
      // A draft in a submodule that hides its untracked files.
      await git(lib, "config", "status.showUntrackedFiles", "no");
      await writeFile(join(lib, "draft.txt"), "draft\n");
      expect((await problems())!.join()).toContain("changes to submodules (vendor/lib)");
      await rm(join(lib, "draft.txt"));
      // A topic branch in the submodule, its HEAD back on the pinned commit; then a stash there.
      await git(lib, "checkout", "-q", "-b", "topic");
      await commit(lib, "topic work");
      await git(lib, "checkout", "-q", "--detach", "origin/main");
      await git(lib, "branch", "-q", "-f", "main", "origin/main");
      await git(work, "-c", "protocol.file.allow=always", "submodule", "update", "-q");
      expect((await problems())!.join()).toContain("submodules hold commits no remote has (vendor/lib");
      await git(lib, "branch", "-q", "-D", "topic");
      expect(await problems()).toEqual([]);
      await writeFile(join(lib, "a.txt"), "stashed\n");
      await git(lib, "-c", "user.name=T", "-c", "user.email=t@example.com", "stash", "-q");
      expect((await problems())!.join()).toContain("submodules hold commits no remote has (vendor/lib");
      await git(lib, "stash", "drop", "-q");
      expect(await problems()).toEqual([]);
      // An edit hidden by assume-unchanged; a skip-worktree file that is absent (a sparse checkout) is fine.
      await writeFile(join(work, "f.txt"), "local\n");
      await git(work, "update-index", "--assume-unchanged", "f.txt");
      expect((await problems())!.join()).toContain("its tracked files f.txt are marked assume-unchanged or skip-worktree");
      await git(work, "update-index", "--no-assume-unchanged", "f.txt");
      await git(work, "checkout", "-q", "--", "f.txt");
      await git(work, "update-index", "--skip-worktree", "f.txt");
      await rm(join(work, "f.txt"));
      expect(await problems()).toEqual([]);
      await git(work, "update-index", "--no-skip-worktree", "f.txt");
      await git(work, "checkout", "-q", "--", "f.txt");
      // A staged deletion whose file is still there.
      await git(work, "rm", "-q", "--cached", "f.txt");
      expect((await problems())!.join()).toContain("staged changes that differ from the files (f.txt)");
      await git(work, "reset", "-q", "--", "f.txt");
      // The rest of a multi-commit cherry-pick, once one step is committed.
      await mkdir(join(work, ".git", "sequencer"));
      await writeFile(join(work, ".git", "sequencer", "todo"), "pick aaaa next\n");
      expect(await problems()).toEqual(["a cherry-pick or revert is unfinished in its worktree"]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("a rehire that failed after making the agent's folder counts as landed; a folder left by a failed retirement blocks its rehire", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-agent-")));
    try {
      const { source, target, main } = await machines(dir);
      const a = await depsFor(source, "laptop-a", join(dir, "claude-a"));
      const b = await depsFor(target, "laptop-b", join(dir, "claude-b"), {
        rehire: async id => {
          await mkdir(runtimeNames.agentDir(target, id), { recursive: true });
          await writeFile(join(runtimeNames.agentDir(target, id), "meta.json"), "{}");
          throw new Error("meta.json could not be read");
        },
      });
      await rm(transcriptPath(join(dir, "claude-b"), target));
      const exported = await exportForMove({ repo: "app", id: "worker-1", shared: main[1]! }, a.deps);
      try {
        const moved = await importMovedAgent(exported.file, { repo: "app", id: "worker-1", archiveKey: KEY, shared: main[1]! }, b.deps);
        expect(moved).toMatchObject({ resumed: false, stopped: "meta.json could not be read (ib resume worker-1 starts it)" });
        // Its archive and transcript stay: the agent is there.
        expect(await readdir(runtimeNames.archiveDir(target))).toEqual([isLocalKey]);
        expect(await readFile(transcriptPath(join(dir, "claude-b"), target), "utf8")).toBe(CONVERSATION);
      } finally { await exported.cleanup(); }
      // A folder left by a failed retirement, even without its metadata, blocks the rehire: said so.
      await rm(runtimeNames.archiveDir(source), { recursive: true, force: true });
      const left = await depsFor(source, "laptop-a", join(dir, "claude-a"), { retireFails: "after" });
      await mkdir(join(runtimeNames.agentDir(source, "worker-1"), "repo"), { recursive: true });
      await expect(exportForMove({ repo: "app", id: "worker-1", shared: main[1]! }, left.deps))
        .rejects.toThrow(`its folder ${runtimeNames.agentDir(source, "worker-1")} is still there`);
      expect(left.calls.rehired).toEqual([]);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("an import works in the scratch folder its pack came into, however old that folder looks", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-agent-")));
    try {
      const { source, target, main } = await machines(dir);
      const a = await depsFor(source, "laptop-a", join(dir, "claude-a"));
      const b = await depsFor(target, "laptop-b", join(dir, "claude-b"));
      await rm(transcriptPath(join(dir, "claude-b"), target));
      const exported = await exportForMove({ repo: "app", id: "worker-1", shared: main[1]! }, a.deps);
      try {
        // As a received pack is kept: named `bundle`, in a scratch folder a slow transfer left hours old.
        const scratch = await bundleScratch(target);
        await copyFile(exported.file, join(scratch, "bundle"));
        const hoursAgo = new Date(Date.now() - 10 * 60 * 60 * 1000);
        await utimes(scratch, hoursAgo, hoursAgo);
        const moved = await importMovedAgent(join(scratch, "bundle"), { repo: "app", id: "worker-1", archiveKey: KEY, shared: main[1]! }, b.deps, { scratchDir: scratch });
        expect(moved.resumed).toBe(true);
        expect(await readFile(join(scratch, "bundle")).then(() => true, () => false)).toBe(true);
      } finally { await exported.cleanup(); }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("moving back replaces this machine's earlier copy of the session it continues, and puts it back when the move fails", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-agent-")));
    try {
      const { source, target, main } = await machines(dir);
      const claudeB = join(dir, "claude-b");
      const a = await depsFor(source, "laptop-a", join(dir, "claude-a"));
      let fail = true;
      const b = await depsFor(target, "laptop-b", claudeB, {
        rehire: async id => fail ? { ok: false, exitCode: 1, stdout: "", stderr: "tmux" } : { ok: true, exitCode: 0, stdout: `Rehired agent: ${id}`, stderr: "" },
      });
      // The agent lived here before, and went on working where it is now.
      const earlier = `{"sessionId":"${SESSION}"}\n`;
      await writeFile(transcriptPath(join(dir, "claude-a"), source), earlier + `{"more":true}\n`);
      await writeFile(transcriptPath(claudeB, target), earlier);
      const exported = await exportForMove({ repo: "app", id: "worker-1", shared: main[1]! }, a.deps);
      try {
        const request = { repo: "app", id: "worker-1", archiveKey: KEY, shared: main[1]! };
        await expect(importMovedAgent(exported.file, request, b.deps)).rejects.toThrow("Could not rehire worker-1 here: tmux");
        expect(await readFile(transcriptPath(claudeB, target), "utf8")).toBe(earlier);
        fail = false;
        expect((await importMovedAgent(exported.file, request, b.deps)).resumed).toBe(true);
        expect(await readFile(transcriptPath(claudeB, target), "utf8")).toBe(earlier + `{"more":true}\n`);
        // Nothing else is left in the project folder.
        expect(await readdir(dirname(transcriptPath(claudeB, target)))).toEqual([`${SESSION}.jsonl`]);
        // A session that went another way here is not overwritten.
        await rm(join(runtimeNames.agentsDir(target)), { recursive: true, force: true });
        await rm(runtimeNames.archiveDir(target), { recursive: true, force: true });
        await writeFile(transcriptPath(claudeB, target), `{"sessionId":"${SESSION}","other":1}\n`);
        await expect(importMovedAgent(exported.file, request, b.deps)).rejects.toThrow(`A different Claude session ${SESSION} is already here`);
      } finally { await exported.cleanup(); }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("the receiving machine reads only what the pack carried, as regular files, for a Claude agent with a session", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-agent-")));
    try {
      const { target, main } = await machines(dir);
      const b = await depsFor(target, "laptop-b", join(dir, "claude-b"));
      await rm(transcriptPath(join(dir, "claude-b"), target));
      const gitHead = main[1]!;
      /** Pack an archive whose records `change` edits; `build` adds to it. */
      const attempt = async (change: (meta: Record<string, unknown>, manifest: Record<string, unknown>) => void,
        build: (archive: string) => Promise<void> = async () => {}) => {
        const archive = join(dir, `archive-${crypto.randomUUID()}`);
        await mkdir(archive);
        const meta: Record<string, unknown> = { ...agentMeta(target), tmux_session: "x" };
        const manifest: Record<string, unknown> = {
          version: 1, agentId: "worker-1", retiredAt: "2026-12-17T10:15:00Z", repoPath: "/a/app", archiveKey: KEY, worktree: true,
          gitHead, headRef: runtimeNames.retiredHeadRef(KEY), untrackedFiles: [], prunedTeams: [],
        };
        change(meta, manifest);
        await writeFile(join(archive, "meta.json"), JSON.stringify(meta));
        await writeFile(join(archive, "retirement.json"), JSON.stringify(manifest));
        await writeFile(join(archive, "worktree.patch"), "");
        await writeFile(join(archive, "transcript.jsonl"), "{}\n");
        await build(archive);
        const pack = join(dir, `pack-${crypto.randomUUID()}`);
        await packArchive(archive, null, { agentId: "worker-1", archiveKey: KEY, from: { machine: "laptop-a", worktree: "/a/repo" }, running: true }, pack);
        return importMovedAgent(pack, { repo: "app", id: "worker-1", archiveKey: KEY, shared: gitHead }, b.deps);
      };
      expect((await attempt(() => {})).resumed).toBe(true);
      await rm(runtimeNames.archiveDir(target), { recursive: true, force: true });
      await rm(dirname(transcriptPath(join(dir, "claude-b"), target)), { recursive: true, force: true });
      // Its metadata a link to a file elsewhere.
      await writeFile(join(dir, "elsewhere.json"), JSON.stringify(agentMeta(target)));
      await expect(attempt(() => {}, async archive => {
        await rm(join(archive, "meta.json"));
        await symlink(join(dir, "elsewhere.json"), join(archive, "meta.json"));
      })).rejects.toThrow("Malformed move pack: meta.json");
      // A symlink outside the untracked files: a folder rehire would look into.
      await expect(attempt(() => {}, async archive => { await symlink(dir, join(archive, ".claude")); })).rejects.toThrow("Malformed move pack: .claude");
      // An untracked file the manifest names but the pack does not carry.
      await expect(attempt((_meta, manifest) => { manifest.untrackedFiles = ["secret"]; })).rejects.toThrow("Malformed move pack: untracked/secret");
      // No session a rehire resumes, a coordinator, an agent without its own worktree.
      await expect(attempt(meta => { meta.session_id = "../../x"; })).rejects.toThrow("worker-1 has no Claude session to resume");
      await expect(attempt(meta => { meta.agentType = "repo-coordinator"; })).rejects.toThrow("worker-1 has no agent type to derive its sandbox from here");
      await expect(attempt(meta => { meta.worktree = false; })).rejects.toThrow("Only agents with their own worktree can move");
      expect(await readdir(runtimeNames.archiveDir(target)).catch(() => [])).toEqual([]);
      // A type name with a dot, as ib new-agent takes it, moves.
      expect((await attempt(meta => { meta.agentType = "qa.v2"; })).resumed).toBe(true);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("while it stops and packs the agent, and while it imports it, a move says it is still at work every 10 s", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-agent-")));
    try {
      const { source, target, main } = await machines(dir);
      const clock = createFakeClock();
      const gate = Promise.withResolvers<void>();
      const a = await depsFor(source, "laptop-a", join(dir, "claude-a"), { retireGate: gate.promise });
      let beats = 0;
      const exporting = exportForMove({ repo: "app", id: "worker-1", shared: main[1]! }, a.deps, { setTimer: clock.setTimer, onBeat: () => { beats++; } });
      await waitFor(() => a.calls.steps.includes("retire worker-1"), { message: "retiring" });
      clock.advance(MOVE_HEARTBEAT_MS);
      clock.advance(MOVE_HEARTBEAT_MS);
      await waitFor(() => beats === 2, { message: "two beats" });
      gate.resolve();
      const exported = await exporting;
      clock.advance(MOVE_HEARTBEAT_MS);
      expect(beats).toBe(2);
      try {
        const rehiring = Promise.withResolvers<IbCommandResult>();
        const b = await depsFor(target, "laptop-b", join(dir, "claude-b"), { rehire: () => rehiring.promise });
        await rm(transcriptPath(join(dir, "claude-b"), target));
        let importBeats = 0;
        const importing = importMovedAgent(exported.file, { repo: "app", id: "worker-1", archiveKey: KEY, shared: main[1]! }, b.deps,
          { setTimer: clock.setTimer, onBeat: () => { importBeats++; } });
        await waitFor(() => b.calls.rehired.length === 1, { message: "rehiring" });
        clock.advance(MOVE_HEARTBEAT_MS);
        await waitFor(() => importBeats === 1, { message: "a beat during the rehire" });
        rehiring.resolve({ ok: true, exitCode: 0, stdout: "Rehired agent: worker-1", stderr: "" });
        expect((await importing).resumed).toBe(true);
      } finally { await exported.cleanup(); }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});

describe("moving an agent over the trusted link", () => {
  const ID_A = "a1".repeat(32);
  const ID_B = "b2".repeat(32);

  /** B serves the trusted ALPN with move deps over its copy of `app`. */
  function serve(fixture: Fixture, prepare?: (link: ReturnType<typeof createMemoryLink>) => void, cleanupGate?: Promise<void>) {
    const link = createMemoryLink(ID_A, ID_B);
    prepare?.(link);
    const clock = createFakeClock();
    const logs: string[] = [];
    const slot = { busy: false };
    const holds = { taken: 0, released: 0, settling: [] as string[], settled: [] as string[] };
    const pairing = { name: "Alice" as string | null, asked: 0 };
    const done = serveTrustedConnection(link.b, {
      setTimer: clock.setTimer, now: clock.now, peerName: async () => { pairing.asked++; return pairing.name; },
      holdMove: () => { holds.taken++; return () => { holds.released++; }; },
      awaitSettle: archiveKey => new Promise<void>(settled => { holds.settling.push(archiveKey); settleHeld.set(archiveKey, settled); }),
      settleMove: archiveKey => { holds.settled.push(archiveKey); settleHeld.get(archiveKey)?.(); settleHeld.delete(archiveKey); },
      snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }),
      receiveMoveImport: (header, body, options, stillPaired, received, phaseDone, beat) =>
        receiveMoveImport(header, body, options, stillPaired, fixture.deps, received, phaseDone, beat),
      exportForMove: async (request, options) => {
        const exported = await exportForMove(request, fixture.deps, options);
        return { ...exported, cleanup: async () => { await cleanupGate; await exported.cleanup(); } };
      },
      restoreMove: request => restoreMoved(request, fixture.deps),
      moveBundleSlot: slot,
      log: line => logs.push(line),
    });
    const settleHeld = new Map<string, () => void>();
    return { link, clock, logs, done, slot, holds, pairing };
  }

  test("a pushed pack is imported and the agent rehired on the receiving machine, with a space every 10 s while it rehires", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-agent-link-")));
    const { source, target, main } = await machines(dir);
    const a = await depsFor(source, "laptop-a", join(dir, "claude-a"));
    const rehiring = Promise.withResolvers<IbCommandResult>();
    const b = await depsFor(target, "laptop-b", join(dir, "claude-b"), { rehire: () => rehiring.promise });
    await rm(transcriptPath(join(dir, "claude-b"), target));
    const side = serve(b);
    try {
      const exported = await exportForMove({ repo: "app", id: "worker-1", shared: main[1]! }, a.deps);
      try {
        let progress = 0;
        const moving = requestMoveImport(side.link.a, {
          op: MOVE_IMPORT_OP, repo: "app", id: "worker-1", shared: main[1]!, archiveKey: KEY, size: exported.size, sha256: exported.sha256,
        }, exported.dir, "laptop-b", side.clock.setTimer, { onProgress: () => { progress++; } });
        await waitFor(() => b.calls.rehired.length === 1, { message: "rehiring" });
        const before = progress;
        side.clock.advance(MOVE_HEARTBEAT_MS);
        await waitFor(() => progress > before, { message: "a space while it rehires" });
        rehiring.resolve({ ok: true, exitCode: 0, stdout: "Rehired agent: worker-1", stderr: "" });
        expect(await moving).toEqual({ message: "Rehired agent: worker-1", resumed: true, warnings: [] });
      } finally { await exported.cleanup(); }
      expect(b.calls.rehired).toEqual([{ id: "worker-1", opts: { repoPath: target, archiveKey: await placedArchive(target), resume: true } }]);
      expect(side.logs).toContain("peer link: Alice moved worker-1 here, into app");
    } finally {
      side.link.a.close(PEER_CLOSE.done, "done");
      await side.done;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a fetched pack is the paired machine's agent, retired there and streamed here, after a space every 10 s while it is packed", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-agent-link-")));
    const { source, target, main } = await machines(dir);
    const a = await depsFor(target, "laptop-a", join(dir, "claude-a"));
    await rm(transcriptPath(join(dir, "claude-a"), target));
    const gate = Promise.withResolvers<void>();
    const b = await depsFor(source, "laptop-b", join(dir, "claude-b"), { retireGate: gate.promise });
    // B has the agent this time; A pulls it. Its scratch is removed only when the test says.
    const cleaned = Promise.withResolvers<void>();
    const side = serve(b, undefined, cleaned.promise);
    try {
      const pack = join(dir, "pulled");
      const handle = await open(pack, "wx");
      let fetched: { archiveKey: string; size: number };
      let beats = 0;
      try {
        const fetching = requestMoveExport(side.link.a, { repo: "app", id: "worker-1", shared: main[1]! },
          chunk => handle.write(chunk).then(() => {}), "laptop-b", side.clock.setTimer, { onBeat: () => { beats++; } });
        await waitFor(() => b.calls.steps.includes("retire worker-1"), { message: "retiring" });
        side.clock.advance(MOVE_HEARTBEAT_MS);
        await waitFor(() => beats === 1, { message: "a space before the frame" });
        gate.resolve();
        fetched = await fetching;
      } finally { await handle.close(); }
      expect(fetched.archiveKey).toBe(KEY);
      expect(b.calls.steps).toEqual(["capture worker-1", "pause worker-1", "retire worker-1"]);
      // Sent: held until this side says how its import ended.
      await waitFor(() => side.holds.settling.length === 1, { message: "the export awaits its settling" });
      expect(side.holds).toMatchObject({ taken: 1, released: 0, settling: [KEY] });
      const moved = await importMovedAgent(pack, { repo: "app", id: "worker-1", archiveKey: KEY, shared: main[1]! }, a.deps);
      expect(moved.resumed).toBe(true);
      expect(a.calls.rehired).toEqual([{ id: "worker-1", opts: { repoPath: target, archiveKey: await placedArchive(target), resume: true } }]);
      await requestMoveSettled(side.link.a, { repo: "app", id: "worker-1", archiveKey: KEY }, side.clock.setTimer);
      // Settled, but its scratch is still being removed: still held.
      expect(side.holds).toMatchObject({ taken: 1, released: 0, settled: [KEY] });
      cleaned.resolve();
      await waitFor(() => side.holds.released === 1, { message: "released once cleaned up and settled" });
      // An agent it does not have is refused before anything is retired.
      await expect(requestMoveExport(side.link.a, { repo: "app", id: "worker-2", shared: main[1]! }, async () => {}, "laptop-b", side.clock.setTimer))
        .rejects.toThrow(new PeerErrorReply("Agent not found: worker-2"));
    } finally {
      side.link.a.close(PEER_CLOSE.done, "done");
      await side.done;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a pull that did not land has the agent rehired there from exactly its archive, once the bundle slot is free", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-agent-link-")));
    const { source } = await machines(dir);
    let answer: IbCommandResult = { ok: true, exitCode: 0, stdout: "Rehired agent: worker-1", stderr: "" };
    const b = await depsFor(source, "laptop-b", join(dir, "claude-b"), { rehire: async () => answer });
    const side = serve(b);
    try {
      // The export holds the slot (it may be rehiring the agent itself): the restore waits for it, with a space every 10 s.
      side.slot.busy = true;
      let beats = 0;
      const restoring = requestMoveRestore(side.link.a, { repo: "app", id: "worker-1", archiveKey: KEY, resume: true }, "laptop-b", side.clock.setTimer,
        { onBeat: () => { beats++; } });
      // Held, and its heartbeat armed in the same turn.
      await waitFor(() => side.holds.taken === 1, { message: "the restore is held" });
      side.clock.advance(MOVE_HEARTBEAT_MS);
      await waitFor(() => beats === 1, { message: "a space while it waits" });
      expect(b.calls.rehired).toEqual([]);
      side.slot.busy = false;
      side.clock.advance(250);
      expect(await restoring).toEqual({ state: "resumed", detail: "Rehired agent: worker-1" });
      expect(b.calls.rehired).toEqual([{ id: "worker-1", opts: { repoPath: source, archiveKey: KEY, resume: true } }]);
      expect(side.logs).toContain(`peer link: Alice had worker-1 rehired here from ${KEY}: resumed`);
      // One that reconstructed it but could not start it, and one that finds it active again, say so.
      answer = { ok: false, exitCode: 1, stdout: "Reconstructed stopped agent 'worker-1' from x", stderr: "Resume failed: tmux" };
      expect(await requestMoveRestore(side.link.a, { repo: "app", id: "worker-1", archiveKey: KEY, resume: true }, "laptop-b", side.clock.setTimer))
        .toEqual({ state: "stopped", detail: "Resume failed: tmux (ib resume worker-1 starts it)" });
      answer = { ok: false, exitCode: 1, stdout: "", stderr: "Agent 'worker-1' is already active" };
      expect(await requestMoveRestore(side.link.a, { repo: "app", id: "worker-1", archiveKey: KEY, resume: true }, "laptop-b", side.clock.setTimer))
        .toEqual({ state: "active", detail: "Agent 'worker-1' is already active" });
      expect(side.holds).toMatchObject({ taken: 3, released: 3 });
      // The pairing ends while it waits for the slot: no rehire, no reply, and its hold goes.
      side.slot.busy = true;
      const orphaned = requestMoveRestore(side.link.a, { repo: "app", id: "worker-1", archiveKey: KEY, resume: true }, "laptop-b", side.clock.setTimer)
        .catch((err: Error) => err);
      await waitFor(() => side.holds.taken === 4, { message: "the fourth restore is held" });
      side.pairing.name = null;
      side.slot.busy = false;
      side.clock.advance(250);
      await waitFor(() => side.holds.released === 4, { message: "its hold released" });
      expect(b.calls.rehired.length).toBe(3);
      side.link.a.close(PEER_CLOSE.done, "done");
      await orphaned;
    } finally {
      side.link.a.close(PEER_CLOSE.done, "done");
      await side.done;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an export whose heartbeat cannot be written gives the stream up, and rehires the agent there once it is packed", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-agent-link-")));
    const { source, main } = await machines(dir);
    const gate = Promise.withResolvers<void>();
    const b = await depsFor(source, "laptop-b", join(dir, "claude-b"), { retireGate: gate.promise });
    // The reply path backs up: the first space never goes out.
    let cancelled = false;
    const writes: number[] = [];
    const side = serve(b, link => {
      const accept = link.b.acceptBi.bind(link.b);
      link.b.acceptBi = async () => {
        const stream = await accept();
        stream.writeAll = (bytes: Uint8Array) => { writes.push(bytes.length); return new Promise(() => {}); };
        const cancel = stream.cancel.bind(stream);
        stream.cancel = () => { cancelled = true; return cancel(); };
        return stream;
      };
    });
    try {
      const fetching = requestMoveExport(side.link.a, { repo: "app", id: "worker-1", shared: main[1]! }, async () => {}, "laptop-b", side.clock.setTimer)
        .catch((err: Error) => err);
      await waitFor(() => b.calls.steps.includes("retire worker-1"), { message: "retiring" });
      side.clock.advance(MOVE_HEARTBEAT_MS);
      // The space is written a turn after the beat; its idle deadline is armed with it.
      await waitFor(() => writes.length === 1, { message: "a space written" });
      // 30 s on, packed while that space is still pending: the reply waits for
      // it, but only until the space's own deadline (70 s), not 60 s from now.
      side.clock.advance(30_000);
      // The first pairing lookup after the retirement is the one right before the reply waits for the space.
      const asked = side.pairing.asked;
      gate.resolve();
      await waitFor(() => side.pairing.asked > asked, { message: "packed, and the reply about to wait" });
      await Bun.sleep(20);
      expect(b.calls.rehired).toEqual([]);
      side.clock.advance(30_000);
      await waitFor(() => cancelled, { message: "the stream given up at the space's own deadline" });
      await waitFor(() => b.calls.rehired.length === 1, { message: "rehired there, without a second wait" });
      expect(b.calls.rehired).toEqual([{ id: "worker-1", opts: { repoPath: source, archiveKey: KEY, resume: true } }]);
      await waitFor(() => side.holds.released === side.holds.taken, { message: "its hold released" });
      await fetching;
    } finally {
      side.link.a.close(PEER_CLOSE.done, "done");
      await side.done;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an export whose FIN may have gone out keeps the agent retired there until the requester says how its import ended", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-agent-link-")));
    const { source, main } = await machines(dir);
    const b = await depsFor(source, "laptop-b", join(dir, "claude-b"));
    // The FIN goes out, but the server's wait for it never ends: the link drops first.
    const side = serve(b, link => {
      const accept = link.b.acceptBi.bind(link.b);
      link.b.acceptBi = async () => {
        const stream = await accept();
        const finish = stream.finish.bind(stream);
        stream.finish = async () => { await finish(); await new Promise(() => {}); };
        return stream;
      };
    });
    try {
      const fetched = await requestMoveExport(side.link.a, { repo: "app", id: "worker-1", shared: main[1]! }, async () => {}, "laptop-b", side.clock.setTimer);
      expect(fetched.archiveKey).toBe(KEY);
      side.link.a.close(PEER_CLOSE.done, "gone");
      await waitFor(() => side.logs.some(line => line.includes("ended without a sure FIN")), { message: "the unsure FIN" });
      // Not rehired here: the requester has the pack, and may be importing it.
      expect(b.calls.rehired).toEqual([]);
      expect(side.holds).toMatchObject({ settling: [KEY], released: 0 });
    } finally {
      side.link.a.close(PEER_CLOSE.done, "done");
      await side.done;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a receiver's spaces after its receipt have their own limit, whatever the pack's size: past it the push's outcome is unknown", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-agent-link-")));
    try {
      // 64 KiB: the body would allow 65 markers, none of them used.
      await writeFile(join(dir, "0"), Buffer.alloc(65_536));
      const header = { op: MOVE_IMPORT_OP, repo: "app", id: "worker-1", shared: "c".repeat(40), archiveKey: KEY, size: 65_536, sha256: "0".repeat(64) } as const;
      const push = async (spaces: number) => {
        const link = createMemoryLink(ID_A, ID_B);
        const clock = createFakeClock();
        try {
          const pushed = requestMoveImport(link.a, header, dir, "laptop-b", clock.setTimer).catch((err: Error) => err);
          const far = await link.b.acceptBi();
          await far.readToEnd(1 << 20);
          // The receipt, then spaces as a rehire's heartbeat sends them, then the reply.
          await far.writeAll(new TextEncoder().encode("\n"));
          await Bun.sleep(10);
          for (let n = 0; n < spaces; n += 100) {
            await far.writeAll(new TextEncoder().encode(" ".repeat(Math.min(100, spaces - n))));
            await Bun.sleep(1);
          }
          await far.writeAll(new TextEncoder().encode(JSON.stringify({ op: MOVE_IMPORT_OP, ok: true, message: "Rehired agent: worker-1", resumed: true, warnings: [] })));
          await far.finish();
          return await pushed;
        } finally { link.a.close(PEER_CLOSE.done, "done"); }
      };
      expect(await push(724)).toEqual({ message: "Rehired agent: worker-1", resumed: true, warnings: [] });
      expect(String(await push(725))).toContain("outcome unknown — check laptop-b");
    } finally { await rm(dir, { recursive: true, force: true }); }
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
      // A refusal after spaces (the export failed after a while) still reads as one.
      const late = requestMoveExport(link.a, { repo: "app", id: "worker-1", shared: "c".repeat(40) }, async () => {}, "laptop-b", clock.setTimer)
        .catch((err: Error) => err);
      const farLate = await link.b.acceptBi();
      await farLate.readToEnd(4096);
      await farLate.writeAll(new TextEncoder().encode("      " + JSON.stringify({ op: "error", reason: "disk full; worker-1 was rehired where it was" })));
      await farLate.finish();
      expect(await late).toEqual(new PeerErrorReply("disk full; worker-1 was rehired where it was"));
      const restoring = requestMoveRestore(link.a, { repo: "app", id: "worker-1", archiveKey: KEY, resume: true }, "laptop-b", clock.setTimer).catch((err: Error) => err);
      const farRestore = await link.b.acceptBi();
      await farRestore.readToEnd(4096);
      await farRestore.writeAll(new TextEncoder().encode(JSON.stringify({ op: "error", reason: 'unknown op "move-restore"' })));
      await farRestore.finish();
      expect(await restoring).toEqual(new PeerErrorReply("laptop-b runs an ib without moves; update ib there"));
    } finally {
      link.a.close(PEER_CLOSE.done, "done");
      await rm(dir, { recursive: true, force: true });
    }
  });
});
