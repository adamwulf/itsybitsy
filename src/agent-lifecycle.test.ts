import { test, expect, describe, afterEach, beforeEach } from "bun:test";
import { Database } from "bun:sqlite";
import { basename, join } from "path";
import { chmod, mkdtemp, rm, mkdir, readdir, realpath, stat, symlink } from "fs/promises";
import { tmpdir } from "os";
import {
  logAgent,
  removeAgentQuestions,
  archiveAgent,
  getDescendantsRecursive,
  isRunningAsAgent,
  resolveGitRoot,
  resolveRetainedHeadRef,
  _formatTimestamp,
  _formatArchiveTimestamp,
  spawnCtx,
  killAgentProcess,
  captureTmuxOutputToFile,
  teardownAgent,
  parseRetirementManifest,
  isSafeRetirementRelativePath,
  findRetiredAgentArchives,
  setSandboxProxyKillForTesting,
  resetSandboxProxyKillForTesting,
  scanAndKillOrphans,
  orphanScanSpawnCtx,
  orphanScanProcessCtx,
  isBunTestCommand,
  snapshotAgentArchive,
} from "./agent-lifecycle";
import { isPidAliveCtx, killPidCtx, sleepMsCtx } from "./agents";
import { setWatchLogPath, resetWatchLogPath } from "./watch-log";
import { setUserHome, resetUserHome } from "./home";
import { machineNameFile } from "./runtime-names";
import type { SpawnFn, SpawnResult } from "./types";

/** Create a temp directory for test isolation */
async function makeTempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "lifecycle-test-"));
}

async function makeTempRepo(): Promise<string> {
  const repo = await makeTempDir();
  setUserHome(join(repo, "home"));
  await Bun.write(machineNameFile(), "studio");
  await Bun.write(join(repo, ".itsybitsy", "repo-id"), "deadbeef");
  return repo;
}

describe("agent-lifecycle", () => {
  afterEach(() => {
    resetUserHome();
    spawnCtx.reset();
    resetSandboxProxyKillForTesting();
  });

  // ── logAgent ───────────────────────────────────────────────────────────

  test.each([2, 128])("retained HEAD lookup propagates git exit %p without trying the legacy ref", async (exitCode) => {
    const calls: string[][] = [];
    spawnCtx.set((cmd) => {
      calls.push(cmd);
      return {
        stdout: new Response("").body,
        stderr: new Response("fatal: cannot read repository").body,
        exited: Promise.resolve(exitCode),
      };
    });
    await expect(resolveRetainedHeadRef("/repo", "archive-key")).rejects.toThrow("fatal: cannot read repository");
    expect(calls).toEqual([["git", "-C", "/repo", "rev-parse", "--verify", "--quiet", "refs/itsybitsy/retired/archive-key/head^{commit}"]]);
  });

  describe("logAgent", () => {
    test("creates agent.log with timestamped entry", async () => {
      const dir = await makeTempDir();
      await logAgent(dir, "Agent started");
      const content = await Bun.file(join(dir, "agent.log")).text();
      expect(content).toMatch(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\] Agent started\n$/);
      await rm(dir, { recursive: true, force: true });
    });

    test("appends to existing agent.log", async () => {
      const dir = await makeTempDir();
      await Bun.write(join(dir, "agent.log"), "[2026-01-01 00:00:00] First entry\n");
      await logAgent(dir, "Second entry");
      const content = await Bun.file(join(dir, "agent.log")).text();
      const lines = content.trim().split("\n");
      expect(lines).toHaveLength(2);
      expect(lines[0]).toBe("[2026-01-01 00:00:00] First entry");
      expect(lines[1]).toMatch(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\] Second entry$/);
      await rm(dir, { recursive: true, force: true });
    });

    test("silently does nothing if directory doesn't exist", async () => {
      // Should not throw
      await logAgent("/nonexistent/path/agent-xyz", "test message");
    });
  });

  // ── removeAgentQuestions ───────────────────────────────────────────────

  describe("removeAgentQuestions", () => {
    test("removes questions for the given agent", async () => {
      const dir = await makeTempDir();
      const ittyDir = join(dir, ".itsybitsy");
      await mkdir(ittyDir, { recursive: true });
      const questionsPath = join(ittyDir, "user-questions.json");
      await Bun.write(
        questionsPath,
        JSON.stringify({
          questions: [
            { agent: "agent-abc", question: "q1", status: "pending" },
            { agent: "agent-xyz", question: "q2", status: "pending" },
            { agent: "agent-abc", question: "q3", status: "pending" },
          ],
        })
      );

      await removeAgentQuestions(dir, "agent-abc");

      const data = await Bun.file(questionsPath).json();
      expect(data.questions).toHaveLength(1);
      expect(data.questions[0].agent).toBe("agent-xyz");
      await rm(dir, { recursive: true, force: true });
    });

    test("does nothing if file doesn't exist", async () => {
      // Should not throw
      await removeAgentQuestions("/nonexistent/path", "agent-abc");
    });

    test("does nothing if no questions array", async () => {
      const dir = await makeTempDir();
      const ittyDir = join(dir, ".itsybitsy");
      await mkdir(ittyDir, { recursive: true });
      await Bun.write(join(ittyDir, "user-questions.json"), JSON.stringify({ other: "data" }));
      await removeAgentQuestions(dir, "agent-abc");
      // Should not throw
      await rm(dir, { recursive: true, force: true });
    });
  });

  // ── archiveAgent ───────────────────────────────────────────────────────

  describe("archiveAgent", () => {
    test.each([
      { model: "codex:gpt-5.5", folder: "archived_sessions", observed: "path", suffix: ".jsonl.zst", foreign: false },
      { model: "fugu:default", folder: "sessions/2026/12/10", observed: "id", suffix: ".jsonl", foreign: false },
      { model: "lmstudio:local", folder: "archived_sessions", observed: "none", suffix: ".jsonl.zst", foreign: false },
      { model: "codex:gpt-5.5", folder: "archived_sessions", observed: "none", suffix: ".jsonl", foreign: true },
    ])("checks the $model rollout from $folder (foreign=$foreign)", async ({ model, folder, observed, suffix, foreign }) => {
      const repo = await makeTempRepo();
      const agentId = "agent-transcript";
      const agentDir = join(repo, ".itsybitsy", "agents", agentId);
      const sessionId = "deadbeef-1234-5678-90ab-cdef00001111";
      const resumeId = "12345678-1234-5678-90ab-cdef00001111";
      const codexStore = join(repo, "home", ".codex");
      const originalCodexHome = process.env.CODEX_HOME;
      process.env.CODEX_HOME = observed === "path" ? join(repo, "closing-codex-home") : codexStore;
      try {
        const revision = observed === "path" ? "_deadbeef-1234-5678-90ab-cdef00002222" : "";
        const hour = observed === "path" ? "09" : "12";
        const path = join(codexStore, folder, `rollout-2026-12-10T${hour}-00-00-${sessionId}${revision}${suffix}`);
        const cwd = foreign ? join(repo, "other-workspace") : join(agentDir, "repo");
        const transcript = new TextEncoder().encode(`${JSON.stringify({
          type: "session_meta", payload: { id: sessionId, cwd },
        })}\n{"type":"response_item"}\n`);
        const bytes = suffix.endsWith(".zst") ? Uint8Array.from(Bun.zstdCompressSync(transcript)) : transcript;
        await Bun.write(path, bytes);
        const activeFolder = join(codexStore, "sessions", "2026", "12", "10");
        const oldPath = join(activeFolder, `rollout-2026-12-10T10-00-00-${sessionId}.jsonl`);
        if (observed !== "none") {
          await Bun.write(join(codexStore, folder, `rollout-2026-12-10T00-00-00-${resumeId}.jsonl`),
            `${JSON.stringify({ type: "session_meta", payload: { id: resumeId, cwd } })}\n`);
        }
        if (observed === "path") {
          await Bun.write(oldPath, `${JSON.stringify({ type: "session_meta", payload: { id: sessionId, cwd } })}\n`);
          // A prompt revert after a clock change can sort earlier than the
          // old rollout. A separate native index still selects its compressed sibling.
          const sqliteHome = join(codexStore, "index");
          await mkdir(sqliteHome);
          await Bun.write(join(codexStore, "config.toml"), 'sqlite_home = "index"\n');
          const db = new Database(join(sqliteHome, "state_5.sqlite"));
          try {
            db.run("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)");
            db.run("INSERT INTO threads VALUES (?, ?)", [sessionId, join(activeFolder, basename(path).slice(0, -4))]);
          } finally {
            db.close();
          }
        }
        await Bun.write(join(agentDir, "meta.json"), JSON.stringify({
          id: agentId, model, codex_session_id: observed === "none" ? sessionId : resumeId,
          ...(observed === "none" ? {} : { transcript: { sessionId, path: observed === "path" ? oldPath : undefined } }),
        }));

        const result = await archiveAgent(repo, agentId, agentDir, { transcriptCheckout: join(agentDir, "repo") });

        const archived = Bun.file(join(result.archivePath!, `transcript${suffix}`));
        if (foreign) {
          expect(result.warnings).toContainEqual(expect.stringContaining("does not belong to the agent checkout"));
          expect(await archived.exists()).toBe(false);
        } else {
          expect(result.warnings).toEqual([]);
          expect(await archived.bytes()).toEqual(bytes);
        }
        expect(await Bun.file(path).bytes()).toEqual(bytes);
      } finally {
        if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
        else process.env.CODEX_HOME = originalCodexHome;
        await rm(repo, { recursive: true, force: true });
      }
    });

    test("skips transcripts from a shared checkout without a verified session binding", async () => {
      const repo = await makeTempRepo();
      const agentId = "agent-shared";
      const agentDir = join(repo, ".itsybitsy", "agents", agentId);
      const sessionId = "deadbeef-1234-5678-90ab-cdef00001111";
      try {
        await Bun.write(join(agentDir, "meta.json"), JSON.stringify({ id: agentId, worktree: false, session_id: sessionId }));
        await Bun.write(join(repo, "home", ".claude", "projects", repo.replace(/[^A-Za-z0-9]/g, "-"), `${sessionId}.jsonl`),
          '{"type":"user","message":"operator session"}\n');

        const result = await archiveAgent(repo, agentId, agentDir, { transcriptCheckout: repo });

        expect(result.warnings).toContainEqual(expect.stringContaining("shared checkout has no verified transcript identity"));
        expect(await Bun.file(join(result.archivePath!, "transcript.jsonl")).exists()).toBe(false);
      } finally {
        await rm(repo, { recursive: true, force: true });
      }
    });

    test("warns when a transcript is a symlink and still archives metadata", async () => {
      const repo = await makeTempRepo();
      const agentId = "agent-transcript";
      const agentDir = join(repo, ".itsybitsy", "agents", agentId);
      const sessionId = "deadbeef-1234-5678-90ab-cdef00001111";
      const logs = join(repo, "home", ".gemini", "antigravity-cli", "brain", sessionId, ".system_generated", "logs");
      try {
        await mkdir(logs, { recursive: true });
        await Bun.write(join(repo, "private.jsonl"), "private content\n");
        await symlink(join(repo, "private.jsonl"), join(logs, "transcript_full.jsonl"));
        await Bun.write(join(agentDir, "meta.json"), JSON.stringify({
          id: agentId, model: "agy:gemini", agy_conversation_id: sessionId,
        }));

        const result = await archiveAgent(repo, agentId, agentDir, { transcriptCheckout: join(agentDir, "repo") });

        expect(result.warnings).toContainEqual(expect.stringContaining("could not archive transcript"));
        expect(await Bun.file(join(result.archivePath!, "transcript.jsonl")).exists()).toBe(false);
        expect(await Bun.file(join(result.archivePath!, "meta.json")).exists()).toBe(true);
      } finally {
        await rm(repo, { recursive: true, force: true });
      }
    });

    test("archives output.log, agent.log, meta.json", async () => {
      const dir = await makeTempRepo();
      const repoPath = dir;
      const agentId = "agent-test";
      const agentDir = join(dir, ".itsybitsy", "agents", agentId);
      const archiveDir = join(dir, ".itsybitsy", "archive");
      await mkdir(agentDir, { recursive: true });
      await mkdir(archiveDir, { recursive: true });

      await Bun.write(join(agentDir, "output.log"), "tmux output");
      await Bun.write(join(agentDir, "agent.log"), "log entry");
      await Bun.write(join(agentDir, "meta.json"), '{"id":"agent-test"}');

      const result = await archiveAgent(repoPath, agentId, agentDir);
      expect(result.archivePath).not.toBeNull();
      expect(result.prunedTeams).toEqual([]);

      // Archive folder should exist
      const archiveEntries = await readdir(archiveDir);
      expect(archiveEntries).toHaveLength(1);
      expect(archiveEntries[0]).toMatch(/^\d{8}-\d{6}-agent-test$/);

      const archiveFolder = join(archiveDir, archiveEntries[0]!);

      // output.log was moved (should not exist in source)
      expect(await Bun.file(join(agentDir, "output.log")).exists()).toBe(false);
      expect(await Bun.file(join(archiveFolder, "output.log")).text()).toBe("tmux output");

      // agent.log was copied (should still exist in source)
      expect(await Bun.file(join(agentDir, "agent.log")).exists()).toBe(true);
      expect(await Bun.file(join(archiveFolder, "agent.log")).text()).toBe("log entry");

      // meta.json was copied
      expect(await Bun.file(join(archiveFolder, "meta.json")).text()).toBe('{"id":"agent-test"}');

      await rm(dir, { recursive: true, force: true });
    });

    test("archives settings.local.json (move) and debug-logs/ (copy)", async () => {
      const dir = await makeTempRepo();
      const agentDir = join(dir, ".itsybitsy", "agents", "agent-test");
      const archiveDir = join(dir, ".itsybitsy", "archive");
      await mkdir(agentDir, { recursive: true });
      await mkdir(archiveDir, { recursive: true });
      await mkdir(join(agentDir, "debug-logs"), { recursive: true });

      await Bun.write(join(agentDir, "meta.json"), '{"id":"agent-test"}');
      await Bun.write(join(agentDir, "settings.local.json"), '{"permissions":{}}');
      await Bun.write(join(agentDir, "debug-logs", "capture.log"), "debug data");

      const result = await archiveAgent(dir, "agent-test", agentDir);
      expect(result.archivePath).not.toBeNull();

      const archiveEntries = await readdir(archiveDir);
      const archiveFolder = join(archiveDir, archiveEntries[0]!);

      // settings.local.json moved
      expect(await Bun.file(join(agentDir, "settings.local.json")).exists()).toBe(false);
      expect(await Bun.file(join(archiveFolder, "settings.local.json")).text()).toBe('{"permissions":{}}');

      // debug-logs/ copied
      expect(await Bun.file(join(agentDir, "debug-logs", "capture.log")).exists()).toBe(true);
      expect(await Bun.file(join(archiveFolder, "debug-logs", "capture.log")).text()).toBe("debug data");

      await rm(dir, { recursive: true, force: true });
    });

    test("returns null if nothing to archive", async () => {
      const dir = await makeTempRepo();
      const agentDir = join(dir, ".itsybitsy", "agents", "agent-empty");
      await mkdir(agentDir, { recursive: true });

      const result = await archiveAgent(dir, "agent-empty", agentDir);
      expect(result.archivePath).toBeNull();
      expect(result.prunedTeams).toEqual([]);

      await rm(dir, { recursive: true, force: true });
    });

    test("deletes outbox.jsonl and .outbox.lock (not archived)", async () => {
      const dir = await makeTempRepo();
      const agentDir = join(dir, ".itsybitsy", "agents", "agent-test");
      await mkdir(agentDir, { recursive: true });
      // The outbox queue now lives under the CENTRAL coordinator-home root.
      // Point coordinator-home into a sandbox subdir so agentOutboxDir
      // resolves there, plant the queue + lock there, then verify deletion.
      const { setCoordinatorHome, resetCoordinatorHome } = await import("./coordinator");
      const { agentOutboxDir } = await import("./outbox");
      const coordHome = join(dir, "home", ".itsybitsy");
      setCoordinatorHome(coordHome);
      const queueDir = agentOutboxDir({ id: "agent-test", meta: null });
      await mkdir(queueDir, { recursive: true });

      try {
        await Bun.write(join(agentDir, "meta.json"), '{"id":"agent-test"}');
        // Pending queue + held lock at teardown time, in the central location.
        await Bun.write(join(queueDir, "outbox.jsonl"), '{"id":"x","message":"m","fromAgent":"","raw":false,"enqueuedAtMs":1}\n');
        await Bun.write(join(queueDir, "outbox.jsonl.tmp"), "undelivered");
        await Bun.write(join(queueDir, ".outbox.lock"), String(process.pid));

        await archiveAgent(dir, "agent-test", agentDir);

        expect(await readdir(join(queueDir, ".."))).toEqual([]);
        // Both are deleted from the central outbox dir and NOT archived
        // (runtime state only, no historical value).
        expect(await Bun.file(join(queueDir, "outbox.jsonl")).exists()).toBe(false);
        expect(await Bun.file(join(queueDir, ".outbox.lock")).exists()).toBe(false);
        const archiveDir = join(dir, ".itsybitsy", "archive");
        const archiveEntries = await readdir(archiveDir);
        const archiveFolder = join(archiveDir, archiveEntries[0]!);
        expect(await Bun.file(join(archiveFolder, "outbox.jsonl")).exists()).toBe(false);
        expect(await Bun.file(join(archiveFolder, ".outbox.lock")).exists()).toBe(false);
      } finally {
        resetCoordinatorHome();
        await rm(dir, { recursive: true, force: true });
      }
    });

    test("removes the per-agent folder after a statusline rate-limit record was written", async () => {
      const dir = await makeTempRepo();
      const agentDir = join(dir, ".itsybitsy", "agents", "agent-test");
      await mkdir(agentDir, { recursive: true });
      const { setCoordinatorHome, resetCoordinatorHome } = await import("./coordinator");
      const { agentOutboxDir } = await import("./outbox");
      const { recordClaudeRateLimits, CLAUDE_RATE_LIMITS_FILE } = await import("./claude-rate-limits");
      setCoordinatorHome(join(dir, "home", ".itsybitsy"));
      const queueDir = agentOutboxDir({ id: "agent-test", meta: null });

      try {
        await Bun.write(join(agentDir, "meta.json"), '{"id":"agent-test"}');
        await recordClaudeRateLimits(queueDir, { five_hour: { used_percentage: 9, resets_at: 1_900_000_000 } });
        // A statusline run killed between its temp write and the rename.
        await Bun.write(join(queueDir, `${CLAUDE_RATE_LIMITS_FILE}.tmp.12345`), "{}");

        await archiveAgent(dir, "agent-test", agentDir);

        // Without the record removed first, the rmdir fails and the folder
        // stays for good (and every usage read scans it).
        expect(await readdir(join(queueDir, ".."))).toEqual([]);
      } finally {
        resetCoordinatorHome();
        await rm(dir, { recursive: true, force: true });
      }
    });

    test("removes the per-agent folder after a statusline context record was written", async () => {
      const dir = await makeTempRepo();
      const agentDir = join(dir, ".itsybitsy", "agents", "agent-ctx");
      await mkdir(agentDir, { recursive: true });
      const { setCoordinatorHome, resetCoordinatorHome } = await import("./coordinator");
      const { agentOutboxDir } = await import("./outbox");
      const { recordClaudeContextRemaining, CLAUDE_CONTEXT_FILE } = await import("./claude-context");
      setCoordinatorHome(join(dir, "home", ".itsybitsy"));
      const queueDir = agentOutboxDir({ id: "agent-ctx", meta: null });

      try {
        await Bun.write(join(agentDir, "meta.json"), '{"id":"agent-ctx"}');
        await recordClaudeContextRemaining(queueDir, { remainingPct: 42, sessionId: "s1" });
        await Bun.write(join(queueDir, `${CLAUDE_CONTEXT_FILE}.tmp.99999`), "{}");

        await archiveAgent(dir, "agent-ctx", agentDir);

        expect(await readdir(join(queueDir, ".."))).toEqual([]);
      } finally {
        resetCoordinatorHome();
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  describe("retirement manifest and archive discovery", () => {
    for (const namespace of ["itsybitsy", "ittybitty"]) {
      test(`accepts ${namespace} manifests and cleans their pending ref`, async () => {
        const { setUserHome, resetUserHome } = await import("./home");
        const dir = await makeTempDir();
        setUserHome(join(dir, "home"));
        const repo = join(dir, "repo");
        await mkdir(repo);
        await Bun.write(machineNameFile(), "studio");
        await Bun.write(join(repo, ".itsybitsy", "repo-id"), "deadbeef");
        const git = async (...args: string[]) => {
          const proc = Bun.spawn(["git", ...args], { cwd: repo, stdout: "pipe", stderr: "pipe" });
          const text = await new Response(proc.stdout).text();
          expect(await proc.exited).toBe(0);
          return text.trim();
        };
        try {
          await git("init");
          await git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "base");
          const head = await git("rev-parse", "HEAD");
          const key = "20261107-120000-agent-test";
          const ref = `refs/${namespace}/retired/${key}/head`;
          await git("update-ref", ref, head);
          const manifest = { version: 1, agentId: "agent-test", retiredAt: "2026-11-07T12:00:00Z", repoPath: repo, archiveKey: key, worktree: true, gitHead: head, headRef: ref, untrackedFiles: [], prunedTeams: [] };
          expect(parseRetirementManifest(manifest)?.headRef).toBe(ref);
          const agentDir = join(repo, ".itsybitsy", "agents", "agent-test");
          await mkdir(join(agentDir, ".retirement"), { recursive: true });
          await Bun.write(join(agentDir, "meta.json"), JSON.stringify({ id: "agent-test" }));
          await Bun.write(join(agentDir, ".retirement", "prepared-retirement.json"), JSON.stringify(manifest));
          await archiveAgent(repo, "agent-test", agentDir);
          expect(await git("for-each-ref", "--format=%(refname)", ref)).toBe("");

          // A completed archive owns its ref even when interruption left the
          // original preparation marker behind in the live directory.
          await git("update-ref", ref, head);
          await Bun.write(join(repo, ".itsybitsy", "archive", key, "retirement.json"), JSON.stringify(manifest));
          await archiveAgent(repo, "agent-test", agentDir);
          expect(await git("for-each-ref", "--format=%(refname)", ref)).toBe(ref);
        } finally { resetUserHome(); await rm(dir, { recursive: true, force: true }); }
      });
    }
    test("a snapshot is a retirement's archive of an agent that stays as it is, its HEAD retained until released", async () => {
      const dir = await makeTempDir();
      const repo = join(dir, "repo");
      await mkdir(repo);
      const git = async (cwd: string, ...args: string[]) => {
        const proc = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
        const text = await new Response(proc.stdout).text();
        expect(await proc.exited).toBe(0);
        return text.trim();
      };
      try {
        await git(repo, "init", "-q", "-b", "main");
        await Bun.write(join(repo, "a.txt"), "one\n");
        await git(repo, "add", "a.txt");
        await git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "base");
        const agentDir = join(repo, ".itsybitsy", "agents", "agent-test");
        const worktree = join(agentDir, "repo");
        await mkdir(agentDir, { recursive: true });
        await git(repo, "worktree", "add", "-q", "-b", "agent/agent-test", worktree);
        await Bun.write(join(agentDir, "meta.json"), JSON.stringify({ id: "agent-test", worktree: true }));
        await Bun.write(join(agentDir, "prompt.txt"), "work\n");
        await Bun.write(join(agentDir, "output.log"), "scrollback\n");
        // Work in progress: a tracked edit and an untracked file.
        await Bun.write(join(worktree, "a.txt"), "two\n");
        await mkdir(join(worktree, "notes"));
        await Bun.write(join(worktree, "notes", "todo.txt"), "todo\n");
        const head = await git(worktree, "rev-parse", "HEAD");

        const folder = join(dir, "snapshot");
        const snapshot = await snapshotAgentArchive(repo, "agent-test", agentDir, folder);
        const ref = `refs/itsybitsy/retired/${snapshot.archiveKey}/head`;
        expect(snapshot.manifest).toMatchObject({ agentId: "agent-test", worktree: true, gitHead: head, headRef: ref,
          untrackedFiles: ["notes/todo.txt"], prunedTeams: [] });
        expect(JSON.parse(await Bun.file(join(folder, "retirement.json")).text())).toEqual(snapshot.manifest);
        expect(await Bun.file(join(folder, "meta.json")).json()).toEqual({ id: "agent-test", worktree: true });
        expect(await Bun.file(join(folder, "prompt.txt")).text()).toBe("work\n");
        expect(await Bun.file(join(folder, "output.log")).text()).toBe("scrollback\n");
        expect(await Bun.file(join(folder, "worktree.patch")).text()).toContain("+two");
        expect(await Bun.file(join(folder, "untracked", "notes", "todo.txt")).text()).toBe("todo\n");
        expect(await git(repo, "rev-parse", ref)).toBe(head);
        // The agent itself is as it was: its worktree, its work, its branch and files.
        expect(await Bun.file(join(worktree, "a.txt")).text()).toBe("two\n");
        expect(await Bun.file(join(worktree, "notes", "todo.txt")).text()).toBe("todo\n");
        expect(await git(repo, "rev-parse", "agent/agent-test")).toBe(head);
        expect(await Bun.file(join(agentDir, "meta.json")).exists()).toBe(true);
        expect(await Bun.file(join(agentDir, "output.log")).exists()).toBe(true);
        expect(await readdir(join(repo, ".itsybitsy", "archive")).catch(() => [])).toEqual([]);
        // Released: the ref and the prepared payload go; a retirement can be prepared again.
        await snapshot.release();
        expect(await git(repo, "for-each-ref", "--format=%(refname)", ref)).toBe("");
        expect(await readdir(agentDir)).not.toContain(".retirement");
        const again = await snapshotAgentArchive(repo, "agent-test", agentDir, join(dir, "again"));
        await again.release();
      } finally { await rm(dir, { recursive: true, force: true }); }
    });

    test("validates safe relative paths and rejects traversal", () => {
      expect(isSafeRetirementRelativePath("nested/file.txt")).toBe(true);
      expect(isSafeRetirementRelativePath("../escape")).toBe(false);
      expect(isSafeRetirementRelativePath("/absolute")).toBe(false);
      expect(isSafeRetirementRelativePath("nested//file")).toBe(false);
    });

    test("parses a version-1 no-worktree manifest", () => {
      const manifest = parseRetirementManifest({
        version: 1,
        agentId: "agent-test",
        retiredAt: "2026-07-03T12:00:00.000Z",
        repoPath: "/tmp/repo",
        archiveKey: "20260703-120000-agent-test",
        worktree: false,
        gitHead: null,
        headRef: null,
        untrackedFiles: [],
        prunedTeams: [],
      }, "agent-test");
      expect(manifest?.version).toBe(1);
      expect(manifest?.agentId).toBe("agent-test");
    });

    test("scans timestamped folders by meta.id and returns newest first", async () => {
      const dir = await makeTempDir();
      const archiveRoot = join(dir, ".itsybitsy", "archive");
      for (const stamp of ["20260703-110000", "20260703-120000"]) {
        const archiveKey = `${stamp}-agent-test`;
        const archiveDir = join(archiveRoot, archiveKey);
        await mkdir(archiveDir, { recursive: true });
        await Bun.write(join(archiveDir, "meta.json"), JSON.stringify({
          id: "agent-test",
          tmux_session: "tmux-agent-test",
        }));
        await Bun.write(join(archiveDir, "retirement.json"), JSON.stringify({
          version: 1,
          agentId: "agent-test",
          retiredAt: "2026-07-03T12:00:00.000Z",
          repoPath: dir,
          archiveKey,
          worktree: false,
          gitHead: null,
          headRef: null,
          untrackedFiles: [],
          prunedTeams: [],
        }));
      }

      const matches = await findRetiredAgentArchives(dir, "agent-test");
      expect(matches).toHaveLength(2);
      expect(matches[0]!.archiveKey).toBe("20260703-120000-agent-test");
      expect(matches[1]!.archiveKey).toBe("20260703-110000-agent-test");
      await rm(dir, { recursive: true, force: true });
    });
  });

  // ── archiveAgent / teardownAgent — team prune (§16.5) ───────────────────
  // archiveAgent eagerly prunes the agent from every team it belonged to and
  // returns the pruned (team, id) pairs; teardownAgent threads them up. The
  // membership write is unconditional (runs even when there are no artifacts).
  // teams.json is isolated via setCoordinatorHome so these never touch the real
  // ~/.itsybitsy/teams.json.

  describe("archiveAgent / teardownAgent team prune", () => {
    test("archiveAgent prunes the agent from every team it was in and returns the pairs", async () => {
      const { setCoordinatorHome, resetCoordinatorHome } = await import("./coordinator");
      const { createTeam, addMember, getTeam } = await import("./teams");
      const home = await mkdtemp(join(tmpdir(), "lc-teams-"));
      setCoordinatorHome(home);
      try {
        const dir = await makeTempRepo();
        const agentDir = join(dir, ".itsybitsy", "agents", "agent-arch");
        await mkdir(agentDir, { recursive: true });
        await Bun.write(join(agentDir, "meta.json"), '{"id":"agent-arch"}');

        // agent-arch is in two teams alongside a survivor; survivor must remain.
        await createTeam("backend", "", 1000);
        await createTeam("frontend", "", 1000);
        await addMember("backend", "agent-arch");
        await addMember("backend", "agent-keep");
        await addMember("frontend", "agent-arch");

        const result = await archiveAgent(dir, "agent-arch", agentDir);

        // Archive path is still returned (meta.json existed).
        expect(result.archivePath).not.toBeNull();
        // Pruned from BOTH teams; pairs name the team + the departed id.
        expect(result.prunedTeams).toEqual([
          { team: "backend", id: "agent-arch" },
          { team: "frontend", id: "agent-arch" },
        ]);
        // Survivor still present; departed removed from both rosters.
        expect((await getTeam("backend"))!.members).toEqual(["agent-keep"]);
        expect((await getTeam("frontend"))!.members).toEqual([]);

        await rm(dir, { recursive: true, force: true });
      } finally {
        resetCoordinatorHome();
        await rm(home, { recursive: true, force: true });
      }
    });

    test("archiveAgent returns prunedTeams:[] for an agent in no team (still returns archivePath)", async () => {
      const { setCoordinatorHome, resetCoordinatorHome } = await import("./coordinator");
      const { createTeam, addMember } = await import("./teams");
      const home = await mkdtemp(join(tmpdir(), "lc-teams-"));
      setCoordinatorHome(home);
      try {
        const dir = await makeTempRepo();
        const agentDir = join(dir, ".itsybitsy", "agents", "agent-solo");
        await mkdir(agentDir, { recursive: true });
        await Bun.write(join(agentDir, "meta.json"), '{"id":"agent-solo"}');

        // A team exists but agent-solo is not in it.
        await createTeam("backend", "", 1000);
        await addMember("backend", "agent-other");

        const result = await archiveAgent(dir, "agent-solo", agentDir);
        expect(result.archivePath).not.toBeNull();
        expect(result.prunedTeams).toEqual([]);

        await rm(dir, { recursive: true, force: true });
      } finally {
        resetCoordinatorHome();
        await rm(home, { recursive: true, force: true });
      }
    });

    test("archiveAgent prunes unconditionally even when there are no artifacts to archive", async () => {
      const { setCoordinatorHome, resetCoordinatorHome } = await import("./coordinator");
      const { createTeam, addMember, getTeam } = await import("./teams");
      const home = await mkdtemp(join(tmpdir(), "lc-teams-"));
      setCoordinatorHome(home);
      try {
        const dir = await makeTempRepo();
        const agentDir = join(dir, ".itsybitsy", "agents", "agent-empty");
        await mkdir(agentDir, { recursive: true }); // no output/agent/meta files

        await createTeam("backend", "", 1000);
        await addMember("backend", "agent-empty");
        await addMember("backend", "agent-keep");

        const result = await archiveAgent(dir, "agent-empty", agentDir);
        // No artifacts → null archive path, but the prune STILL ran (§16.5).
        expect(result.archivePath).toBeNull();
        expect(result.prunedTeams).toEqual([{ team: "backend", id: "agent-empty" }]);
        expect((await getTeam("backend"))!.members).toEqual(["agent-keep"]);

        await rm(dir, { recursive: true, force: true });
      } finally {
        resetCoordinatorHome();
        await rm(home, { recursive: true, force: true });
      }
    });

    test("teardownAgent threads the pruned pairs up through its return", async () => {
      const { setCoordinatorHome, resetCoordinatorHome } = await import("./coordinator");
      const { createTeam, addMember, getTeam } = await import("./teams");
      const home = await mkdtemp(join(tmpdir(), "lc-teams-"));
      setCoordinatorHome(home);
      // teardownAgent runs tmux/git via spawnCtx — fake them so it succeeds.
      // has-session / pgrep fail (no live session) so teardown skips kill paths.
      spawnCtx.set((cmd: string[]) => {
        const fails = cmd.includes("has-session") || cmd[0] === "pgrep";
        return {
          stdout: new Response("").body!,
          stderr: new Response("").body!,
          exited: Promise.resolve(fails ? 1 : 0),
        } as SpawnResult;
      });
      try {
        const dir = await makeTempRepo();
        const agentDir = join(dir, ".itsybitsy", "agents", "agent-td");
        await mkdir(agentDir, { recursive: true });
        await Bun.write(join(agentDir, "meta.json"), '{"id":"agent-td"}');

        await createTeam("backend", "", 1000);
        await addMember("backend", "agent-td");
        await addMember("backend", "agent-keep");

        const result = await teardownAgent(dir, "agent-td", agentDir, { tmux_session: "t-agent-td" });
        expect(result.ok).toBe(true);
        expect(result.prunedTeams).toEqual([{ team: "backend", id: "agent-td" }]);
        expect((await getTeam("backend"))!.members).toEqual(["agent-keep"]);

        await rm(dir, { recursive: true, force: true });
      } finally {
        spawnCtx.reset();
        resetCoordinatorHome();
        await rm(home, { recursive: true, force: true });
      }
    });

    test("teardownAgent terminates the detached sandbox proxy", async () => {
      const { setCoordinatorHome, resetCoordinatorHome } = await import("./coordinator");
      const home = await mkdtemp(join(tmpdir(), "lc-proxy-home-"));
      const dir = await makeTempRepo();
      const agentDir = join(dir, ".itsybitsy", "agents", "agent-proxy");
      await mkdir(agentDir, { recursive: true });
      await Bun.write(join(agentDir, "meta.json"), '{"id":"agent-proxy"}');
      await Bun.write(join(agentDir, "sandbox-proxy.pid"), "54321\n");
      setCoordinatorHome(home);
      spawnCtx.set((cmd: string[]) => ({
        stdout: new Response("").body!,
        stderr: new Response("").body!,
        exited: Promise.resolve(cmd.includes("has-session") || cmd[0] === "pgrep" ? 1 : 0),
      }) as SpawnResult);
      const killed: number[] = [];
      setSandboxProxyKillForTesting((pid) => { killed.push(pid); });
      try {
        const result = await teardownAgent(
          dir,
          "agent-proxy",
          agentDir,
          { tmux_session: "t-agent-proxy", sandbox_proxy_pid: 54321 },
        );
        expect(result.ok).toBe(true);
        expect(killed).toEqual([54321]);
      } finally {
        resetCoordinatorHome();
        await rm(home, { recursive: true, force: true });
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  // ── getDescendantsRecursive ────────────────────────────────────────────

  describe("getDescendantsRecursive", () => {
    test("returns just the manager when no children exist", async () => {
      const dir = await makeTempDir();
      const agentsDir = join(dir, "agents");
      await mkdir(join(agentsDir, "agent-root"), { recursive: true });
      await Bun.write(
        join(agentsDir, "agent-root", "meta.json"),
        JSON.stringify({ id: "agent-root", manager: null })
      );

      const result = await getDescendantsRecursive(agentsDir, "agent-root");
      expect(result).toEqual(["agent-root"]);
      await rm(dir, { recursive: true, force: true });
    });

    test("returns manager + children + grandchildren depth-first", async () => {
      const dir = await makeTempDir();
      const agentsDir = join(dir, "agents");

      // Create: root -> child1, child2; child1 -> grandchild
      for (const id of ["agent-root", "agent-child1", "agent-child2", "agent-grandchild"]) {
        await mkdir(join(agentsDir, id), { recursive: true });
      }
      await Bun.write(join(agentsDir, "agent-root", "meta.json"), JSON.stringify({ id: "agent-root", manager: null }));
      await Bun.write(join(agentsDir, "agent-child1", "meta.json"), JSON.stringify({ id: "agent-child1", manager: "agent-root" }));
      await Bun.write(join(agentsDir, "agent-child2", "meta.json"), JSON.stringify({ id: "agent-child2", manager: "agent-root" }));
      await Bun.write(join(agentsDir, "agent-grandchild", "meta.json"), JSON.stringify({ id: "agent-grandchild", manager: "agent-child1" }));

      const result = await getDescendantsRecursive(agentsDir, "agent-root");
      expect(result[0]).toBe("agent-root");
      expect(result).toContain("agent-child1");
      expect(result).toContain("agent-child2");
      expect(result).toContain("agent-grandchild");
      expect(result).toHaveLength(4);

      // Grandchild should come after child1 (depth-first)
      const child1Idx = result.indexOf("agent-child1");
      const grandchildIdx = result.indexOf("agent-grandchild");
      expect(grandchildIdx).toBeGreaterThan(child1Idx);

      await rm(dir, { recursive: true, force: true });
    });

    test("handles empty agents directory", async () => {
      const dir = await makeTempDir();
      const agentsDir = join(dir, "agents");
      await mkdir(agentsDir, { recursive: true });

      const result = await getDescendantsRecursive(agentsDir, "nonexistent");
      expect(result).toEqual(["nonexistent"]);
      await rm(dir, { recursive: true, force: true });
    });

    // meta.manager can form a cycle or name the agent itself; the dashboard
    // draws those agents (SPEC §20.5), so `!` and `r` reach this walk.
    /** An agents dir holding one meta.json per `[id, manager]`. */
    async function agentsDirWith(managers: [string, string | null][]): Promise<{ dir: string; agentsDir: string }> {
      const dir = await makeTempDir();
      const agentsDir = join(dir, "agents");
      for (const [id, manager] of managers) {
        await mkdir(join(agentsDir, id), { recursive: true });
        await Bun.write(join(agentsDir, id, "meta.json"), JSON.stringify({ id, manager }));
      }
      return { dir, agentsDir };
    }

    test("a two-agent manager cycle ends and lists both agents once, the manager first", async () => {
      const { dir, agentsDir } = await agentsDirWith([["agent-a", "agent-b"], ["agent-b", "agent-a"]]);
      try {
        expect(await getDescendantsRecursive(agentsDir, "agent-a")).toEqual(["agent-a", "agent-b"]);
        expect(await getDescendantsRecursive(agentsDir, "agent-b")).toEqual(["agent-b", "agent-a"]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    test("a three-agent manager cycle ends from each member and lists every member once, the manager first", async () => {
      // a names b, b names c, c names a: a manages c, c manages b, b manages a.
      const { dir, agentsDir } = await agentsDirWith([
        ["agent-a", "agent-b"], ["agent-b", "agent-c"], ["agent-c", "agent-a"],
      ]);
      try {
        expect(await getDescendantsRecursive(agentsDir, "agent-a")).toEqual(["agent-a", "agent-c", "agent-b"]);
        expect(await getDescendantsRecursive(agentsDir, "agent-b")).toEqual(["agent-b", "agent-a", "agent-c"]);
        expect(await getDescendantsRecursive(agentsDir, "agent-c")).toEqual(["agent-c", "agent-b", "agent-a"]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    test("a manager cycle's walk reaches the agents beneath every member, each once", async () => {
      const { dir, agentsDir } = await agentsDirWith([
        ["agent-a", "agent-b"], ["agent-b", "agent-a"], ["agent-a-worker", "agent-a"], ["agent-b-worker", "agent-b"],
      ]);
      try {
        const result = await getDescendantsRecursive(agentsDir, "agent-a");
        expect(result[0]).toBe("agent-a");
        expect([...result].sort()).toEqual(["agent-a", "agent-a-worker", "agent-b", "agent-b-worker"]);
        // agent-b-worker is reached through agent-b.
        expect(result.indexOf("agent-b-worker")).toBeGreaterThan(result.indexOf("agent-b"));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    test("a self-managed agent ends and lists itself once, then its children", async () => {
      const { dir, agentsDir } = await agentsDirWith([["agent-self", "agent-self"], ["agent-kid", "agent-self"]]);
      try {
        expect(await getDescendantsRecursive(agentsDir, "agent-self")).toEqual(["agent-self", "agent-kid"]);
        expect(await getDescendantsRecursive(agentsDir, "agent-kid")).toEqual(["agent-kid"]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  // ── isRunningAsAgent ───────────────────────────────────────────────────

  describe("isRunningAsAgent", () => {
    test("returns true for agent worktree path", async () => {
      expect(await isRunningAsAgent("/repos/proj/.itsybitsy/agents/agent-abc/repo")).toBe(true);
      expect(await isRunningAsAgent("/repos/proj/.itsybitsy/agents/agent-abc/repo/src")).toBe(true);
    });

    test("returns false for non-agent paths (with TMUX unset)", async () => {
      // Save and clear TMUX to prevent tmux session detection
      const savedTmux = process.env.TMUX;
      delete process.env.TMUX;
      try {
        expect(await isRunningAsAgent("/repos/proj")).toBe(false);
        expect(await isRunningAsAgent("/repos/proj/.itsybitsy/agents")).toBe(false);
        expect(await isRunningAsAgent("/repos/proj/.itsybitsy/archive/agent-abc/repo")).toBe(false);
      } finally {
        if (savedTmux !== undefined) process.env.TMUX = savedTmux;
      }
    });
  });

  // ── resolveGitRoot ─────────────────────────────────────────────────────

  describe("resolveGitRoot", () => {
    test("a pipe read error kills git and cancels its other open pipe", async () => {
      const signals: (number | string | undefined)[] = [];
      let cancelled = false;
      spawnCtx.set(() => ({
        stdout: new ReadableStream({ start(controller) { controller.error(new Error("pipe read failed")); } }),
        stderr: new ReadableStream({ cancel() { cancelled = true; } }),
        exited: new Promise<number>(() => {}),
        kill: (signal) => { signals.push(signal); },
      }));
      expect(await resolveGitRoot("/project")).toBeNull();
      expect(signals).toEqual(["SIGKILL"]);
      expect(cancelled).toBe(true);
    });

    test("Git root lookup uses one process for unambiguous results and separate queries when needed", async () => {
      const dir = await realpath(await makeTempDir());
      try {
        const gitConfig = join(dir, "gitconfig");
        await Bun.write(gitConfig, "[user]\n\tname = Test\n\temail = test@example.com\n[core]\n\thooksPath = /dev/null\n");
        // Use only fixture-owned configuration. Inherited GIT_DIR, GIT_WORK_TREE
        // or GIT_INDEX_FILE could otherwise redirect a write out of this fixture.
        const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1" };
        const git = (cwd: string, ...args: string[]) => Bun.$`git ${args}`.cwd(cwd).env(env).quiet();
        const root = join(dir, "project");
        const subdir = join(root, "src");
        const worktree = join(dir, "linked");
        const alias = join(dir, "alias");
        await mkdir(subdir, { recursive: true });
        await git(root, "init");
        await git(root, "commit", "--allow-empty", "-m", "Initial");
        await git(root, "worktree", "add", "--detach", worktree);
        await symlink(worktree, alias);

        const calls: string[][] = [];
        spawnCtx.set((cmd, opts) => {
          calls.push(cmd);
          return Bun.spawn(cmd, { ...opts, env }) as SpawnResult;
        });
        for (const path of [root, subdir, worktree, alias]) {
          calls.length = 0;
          expect(await resolveGitRoot(path)).toBe(root);
          expect(calls).toEqual([["git", "-C", path, "rev-parse", "--git-common-dir", "--git-dir", "--show-toplevel"]]);
        }

        const newlineRoot = join(dir, "line\nbreak");
        await mkdir(newlineRoot);
        await git(newlineRoot, "init");
        calls.length = 0;
        expect(await resolveGitRoot(newlineRoot)).toBe(newlineRoot);
        expect(calls.slice(1).map((cmd) => cmd.slice(4))).toEqual([["--git-common-dir"], ["--git-dir"], ["--show-toplevel"]]);

        const admin = (await git(worktree, "rev-parse", "--absolute-git-dir").text()).trim();
        calls.length = 0;
        expect(await resolveGitRoot(admin)).toBe(root);
        expect(calls.slice(1).map((cmd) => cmd.slice(4))).toEqual([["--git-common-dir"], ["--git-dir"]]);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    test.each(["../../.git", "/repos/myproject/.git"])("resolves worktree common dir %s", async (commonDir) => {
      const worktree = "/repos/myproject/worktrees/my-worktree";
      spawnCtx.set(() => ({
        stdout: new Response([commonDir, "/repos/myproject/.git/worktrees/my-worktree", worktree].join("\n")).body,
        stderr: null,
        exited: Promise.resolve(0),
      }));
      expect(await resolveGitRoot(worktree)).toBe("/repos/myproject");
    });

    test("returns null for non-git directory", async () => {
      spawnCtx.set(() => ({
        stdout: new Response("").body!,
        stderr: new Response("fatal: not a git repository").body!,
        exited: Promise.resolve(128),
      } as SpawnResult));

      const result = await resolveGitRoot("/not/a/repo");
      expect(result).toBeNull();
    });
  });

  // ── formatTimestamp ────────────────────────────────────────────────────

  describe("formatTimestamp", () => {
    test("formats date as YYYY-MM-DD HH:MM:SS", () => {
      const ts = _formatTimestamp(new Date(2026, 2, 8, 14, 30, 45));
      expect(ts).toBe("2026-03-08 14:30:45");
    });
  });

  describe("formatArchiveTimestamp", () => {
    test("formats date as YYYYMMDD-HHMMSS", () => {
      const ts = _formatArchiveTimestamp(new Date(2026, 2, 8, 14, 30, 45));
      expect(ts).toBe("20260308-143045");
    });
  });

  // ── tmux session validation ─────────────────────────────────────────────

  describe("killAgentProcess — invalid tmux session", () => {
    test("returns false for session with shell metacharacters", async () => {
      const result = await killAgentProcess("bad;rm -rf /", {});
      expect(result).toBe(false);
    });

    test("returns false for session with spaces", async () => {
      const result = await killAgentProcess("bad session", {});
      expect(result).toBe(false);
    });

    test("returns false for empty session name", async () => {
      const result = await killAgentProcess("", {});
      expect(result).toBe(false);
    });
  });

  // ── killAgentProcess routes through canonical terminateProcess funnel ─
  //
  // Regression for the EPERM-as-dead bug: previously killAgentProcess called
  // process.kill(pid, 0) directly and treated EPERM as "already dead", so a
  // codex-sandboxed `ib retire` was a silent no-op. After the structural fix,
  // liveness goes through isPidAliveCtx (EPERM-aware) and the kill itself
  // routes through terminateProcess. These tests stub the canonical contexts
  // and verify the kill sequence actually fires + a `[terminate]` watch.log
  // line is written.
  describe("killAgentProcess — canonical funnel + watch.log", () => {
    test("EPERM-as-alive: SIGTERM is sent + [terminate] watch.log entry written", async () => {
      const { isPidAliveCtx, killPidCtx, sleepMsCtx } = await import("./agents");
      const { setWatchLogPath, resetWatchLogPath } = await import("./watch-log");

      const tmpLogDir = await mkdtemp(join(tmpdir(), "kill-agent-log-"));
      const logPath = join(tmpLogDir, "watch.log");
      setWatchLogPath(logPath);
      sleepMsCtx.set(async () => {});

      // Simulate the codex-sandbox EPERM scenario: liveness probe says "alive"
      // (because the canonical _isPidAlive maps EPERM → true).
      let stillAlive = true;
      isPidAliveCtx.set(() => stillAlive);
      const calls: Array<{ pid: number; signal: NodeJS.Signals | number }> = [];
      killPidCtx.set((pid, signal) => {
        calls.push({ pid, signal });
        if (signal === "SIGTERM") stillAlive = false;
        return true;
      });

      // Spawn stub: tmux has-session fails (force the meta.claude_pid fallback).
      spawnCtx.set((cmd: string[]) => {
        // Force the meta.claude_pid fallback: every tmux/pgrep returns failure.
        void cmd;
        return {
          stdout: new Response("").body!,
          stderr: new Response("").body!,
          exited: Promise.resolve(1),
        } as SpawnResult;
      });

      try {
        const result = await killAgentProcess(
          "ib-test-sess",
          { claude_pid: "9876" },
          { agentId: "agent-eperm-victim", repoName: "myrepo" },
        );
        // Pre-fix code would have short-circuited at "already dead" and never
        // sent any signal. Post-fix, SIGTERM is delivered.
        expect(result).toBe(true);
        expect(calls).toEqual([{ pid: 9876, signal: "SIGTERM" }]);

        const { readFile } = await import("fs/promises");
        const log = await readFile(logPath, "utf8");
        expect(log).toContain("[terminate]");
        expect(log).toContain("label=claude");
        expect(log).toContain("agent=myrepo/agent-eperm-victim");
        expect(log).toContain("pid=9876");
        expect(log).toContain("tmux=ib-test-sess");
      } finally {
        isPidAliveCtx.reset();
        killPidCtx.reset();
        sleepMsCtx.reset();
        resetWatchLogPath();
        await rm(tmpLogDir, { recursive: true, force: true });
      }
    });

    test("already-dead PID: no signal sent + [terminate] outcome=not-alive logged", async () => {
      const { isPidAliveCtx, killPidCtx, sleepMsCtx } = await import("./agents");
      const { setWatchLogPath, resetWatchLogPath } = await import("./watch-log");

      const tmpLogDir = await mkdtemp(join(tmpdir(), "kill-agent-dead-"));
      const logPath = join(tmpLogDir, "watch.log");
      setWatchLogPath(logPath);
      sleepMsCtx.set(async () => {});

      isPidAliveCtx.set(() => false); // probe: dead
      let killCalls = 0;
      killPidCtx.set(() => { killCalls++; return true; });

      spawnCtx.set((cmd: string[]) => {
        // Force the meta.claude_pid fallback: every tmux/pgrep returns failure.
        void cmd;
        return {
          stdout: new Response("").body!,
          stderr: new Response("").body!,
          exited: Promise.resolve(1),
        } as SpawnResult;
      });

      try {
        const result = await killAgentProcess(
          "ib-test-dead",
          { claude_pid: "1111" },
          { agentId: "agent-dead", repoName: "r" },
        );
        expect(result).toBe(true);
        expect(killCalls).toBe(0);

        const { readFile } = await import("fs/promises");
        const log = await readFile(logPath, "utf8");
        expect(log).toContain("[terminate] outcome=not-alive");
        expect(log).toContain("agent=r/agent-dead");
      } finally {
        isPidAliveCtx.reset();
        killPidCtx.reset();
        sleepMsCtx.reset();
        resetWatchLogPath();
        await rm(tmpLogDir, { recursive: true, force: true });
      }
    });
  });

  describe("captureTmuxOutputToFile — invalid tmux session", () => {
    test("returns false for session with shell metacharacters", async () => {
      const result = await captureTmuxOutputToFile("$(whoami)", "/tmp/test-output.log");
      expect(result).toBe(false);
    });

    test("returns false for session with backticks", async () => {
      const result = await captureTmuxOutputToFile("`id`", "/tmp/test-output.log");
      expect(result).toBe(false);
    });
  });

  describe("teardownAgent — invalid tmux session", () => {
    test("returns false for meta with invalid tmux session", async () => {
      const tmpDir = await makeTempDir();
      const agentDir = join(tmpDir, "agents", "test-agent");
      await mkdir(agentDir, { recursive: true });

      const result = await teardownAgent(
        tmpDir,
        "test-agent",
        agentDir,
        { tmux_session: "bad;inject" },
      );
      expect(result.ok).toBe(false);
      // Agent is in no team (no setCoordinatorHome / teams.json here), so the
      // unconditional eager prune (FIX 3) finds nothing and returns [].
      expect(result.prunedTeams).toEqual([]);

      await rm(tmpDir, { recursive: true, force: true });
    });

    // FIX 3 (NIT): §16.5 makes the eager team prune UNCONDITIONAL. The
    // invalid-tmux-session early return previously skipped archiveAgent (and
    // thus the prune), silently leaving the corrupt-session agent in its teams.
    // It must now prune the agent from all teams even on this path and thread
    // the real pruned pairs up so the caller can emit the leave notice.
    test("still prunes the agent from all teams on the invalid-tmux-session path", async () => {
      const { setCoordinatorHome, resetCoordinatorHome } = await import("./coordinator");
      const { createTeam, addMember, getTeam } = await import("./teams");
      const home = await mkdtemp(join(tmpdir(), "lc-teams-invalid-tmux-"));
      setCoordinatorHome(home);
      try {
        const tmpDir = await makeTempDir();
        const agentDir = join(tmpDir, "agents", "agent-corrupt");
        await mkdir(agentDir, { recursive: true });

        await createTeam("backend", "", 1000);
        await addMember("backend", "agent-corrupt");
        await addMember("backend", "agent-keep");

        const result = await teardownAgent(
          tmpDir,
          "agent-corrupt",
          agentDir,
          { tmux_session: "bad;inject" }, // invalid → early-return path
        );
        expect(result.ok).toBe(false);
        // Eager prune ran despite the early return: the corrupt-session agent
        // is removed from its team and the pair is threaded up.
        expect(result.prunedTeams).toEqual([{ team: "backend", id: "agent-corrupt" }]);
        // Roster no longer lists the pruned agent.
        expect((await getTeam("backend"))!.members).toEqual(["agent-keep"]);

        await rm(tmpDir, { recursive: true, force: true });
      } finally {
        resetCoordinatorHome();
        await rm(home, { recursive: true, force: true });
      }
    });
  });

  // ── scanAndKillOrphans ─────────────────────────────────────────────────
  //
  // The scan uses an injected snapshot and reads candidate cwd/inodes in one lsof call.
  // All signals are stubbed, and cwd existence is checked under a temporary root.
  describe("scanAndKillOrphans", () => {
    const originalPlatform = process.platform;
    let listings = 0;
    let root = "";
    let agentsDir = "";
    let logPath = "";
    let calls: string[][] = [];
    let signals: Array<{ pid: number; signal: NodeJS.Signals | number }> = [];
    let alive = new Set<number>();
    /** PIDs that survive SIGTERM (a process spinning in native code). */
    let ignoresTerm = new Set<number>();

    type Reply = { stdout: string; exitCode: number };
    function stubScan(commands: Array<{ pid: number; command: string }> | Error, lsof: Reply): void {
      orphanScanProcessCtx.set(async () => {
        listings++;
        if (commands instanceof Error) throw commands;
        return commands;
      });
      orphanScanSpawnCtx.set((cmd: string[]) => {
        calls.push(cmd);
        const reply = cmd[0] === "lsof" ? lsof : { stdout: "", exitCode: 1 };
        return {
          stdout: new Response(reply.stdout).body!,
          stderr: new Response("").body!,
          exited: Promise.resolve(reply.exitCode),
        } as SpawnResult;
      });
    }

    function commands(entries: Array<[number, string]>) {
      return entries.map(([pid, command]) => ({ pid, command }));
    }

    /** One process set of `lsof -Fpin` output; inode null leaves out the `i` line. */
    function lsofSet(pid: number, path: string, inode: bigint | null = 1n): string {
      return `p${pid}\nfcwd\n${inode === null ? "" : `i${inode}\n`}n${path}`;
    }

    function lsofArgv(pids: number[]): string[] {
      return ["lsof", "-a", "-d", "cwd", "-p", pids.join(","), "-Fpin"];
    }

    async function inodeOf(path: string): Promise<bigint> {
      return (await stat(path, { bigint: true })).ino;
    }

    beforeEach(async () => {
      Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
      root = await mkdtemp(join(tmpdir(), "lifecycle-orphans-"));
      agentsDir = join(root, ".itsybitsy", "agents");
      // agent-live still has its directory; agent-gone and agent-gone2 do not.
      await mkdir(join(agentsDir, "agent-live", "repo"), { recursive: true });
      logPath = join(root, "watch.log");
      setWatchLogPath(logPath);
      calls = [];
      listings = 0;
      signals = [];
      alive = new Set<number>();
      ignoresTerm = new Set<number>();
      // The scan must not use the general lifecycle spawner.
      spawnCtx.set(() => { throw new Error("the orphan scan must spawn through orphanScanSpawnCtx"); });
      sleepMsCtx.set(async () => {});
      isPidAliveCtx.set((pid) => alive.has(pid));
      killPidCtx.set((pid, signal) => {
        signals.push({ pid, signal });
        if (signal === "SIGKILL" || (signal === "SIGTERM" && !ignoresTerm.has(pid))) alive.delete(pid);
        return true;
      });
    });

    afterEach(async () => {
      Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
      orphanScanSpawnCtx.reset();
      orphanScanProcessCtx.reset();
      isPidAliveCtx.reset();
      killPidCtx.reset();
      sleepMsCtx.reset();
      resetWatchLogPath();
      await chmod(join(root, "locked"), 0o755).catch(() => {});
      await rm(root, { recursive: true, force: true });
    });

    test("reads one process snapshot and calls lsof once, with only the candidate PIDs comma-joined and -Fpin", async () => {
      const claudePids = [11, 22, 33, 44, 55, 66];
      // Every candidate sits in a live directory outside any agents dir.
      const rootInode = await inodeOf(root);
      stubScan(
        commands([
          [1, "/sbin/launchd"],
          ...claudePids.map((p): [number, string] => [p, `claude --resume session-${p}`]),
          [77, "/usr/libexec/trustd"],
          [88, "/opt/homebrew/bin/bun test src/foo.test.ts"],
          [99, "bun run dev"],
        ]),
        { stdout: [...claudePids, 88].map((p) => lsofSet(p, root, rootInode)).join("\n"), exitCode: 0 },
      );

      expect(await scanAndKillOrphans()).toBe(0);
      expect(listings).toBe(1);
      expect(calls).toEqual([lsofArgv([...claudePids, 88])]);
      expect(signals).toEqual([]);
    });

    test("parses several PIDs from one -Fpin output and terminates each claude orphan", async () => {
      alive = new Set([201, 202]);
      const goneCwd = join(agentsDir, "agent-gone", "repo");
      const gone2Cwd = join(agentsDir, "agent-gone2", "repo", "src");
      stubScan(
        commands([[201, "claude --resume a"], [202, "/usr/local/bin/claude --session-id b"]]),
        { stdout: `${lsofSet(201, goneCwd)}\n${lsofSet(202, gone2Cwd)}`, exitCode: 0 },
      );

      expect(await scanAndKillOrphans()).toBe(2);
      expect(signals).toEqual([
        { pid: 201, signal: "SIGTERM" },
        { pid: 202, signal: "SIGTERM" },
      ]);
      const log = await Bun.file(logPath).text();
      expect(log).toContain(
        "[terminate] outcome=term-exited label=lifecycle-orphan agent=agent-gone pid=201 tmux=<none> reason=agent-dir-deleted",
      );
      expect(log).toContain(
        "[terminate] outcome=term-exited label=lifecycle-orphan agent=agent-gone2 pid=202 tmux=<none> reason=agent-dir-deleted",
      );
    });

    test("claude rule: skips a cwd outside any agents dir, a live agent dir, a pid with no n line, and an unlisted pid", async () => {
      alive = new Set([101, 102, 103, 104, 105]);
      // A deleted cwd outside any agents dir: the claude rule never kills it.
      const outsideCwd = join(root, "elsewhere");
      const liveCwd = join(agentsDir, "agent-live", "repo");
      const goneCwd = join(agentsDir, "agent-gone", "repo");
      stubScan(
        commands([101, 102, 103, 104, 105].map((p): [number, string] => [p, `claude --resume s${p}`])),
        {
          // 104 has a p line but no n line; 105 is not listed at all.
          stdout: `${lsofSet(101, outsideCwd)}\n${lsofSet(102, liveCwd)}\n${lsofSet(103, goneCwd)}\np104\nfcwd`,
          exitCode: 0,
        },
      );

      expect(await scanAndKillOrphans()).toBe(1);
      expect(signals).toEqual([{ pid: 103, signal: "SIGTERM" }]);
      const log = await Bun.file(logPath).text();
      expect(log.trim().split("\n")).toHaveLength(1);
      expect(log).toContain("agent=agent-gone pid=103");
    });

    test("non-zero lsof exit with partial output still processes the listed PIDs", async () => {
      // 301 exited between the snapshot and lsof: lsof exits 1 but still prints 302.
      alive = new Set([302]);
      const goneCwd = join(agentsDir, "agent-gone", "repo");
      stubScan(
        commands([[301, "claude --resume x"], [302, "claude --resume y"]]),
        { stdout: lsofSet(302, goneCwd), exitCode: 1 },
      );

      expect(await scanAndKillOrphans()).toBe(1);
      expect(listings).toBe(1);
      expect(calls).toEqual([lsofArgv([301, 302])]);
      expect(signals).toEqual([{ pid: 302, signal: "SIGTERM" }]);
    });

    test("non-zero lsof exit with no output returns 0 and signals nothing", async () => {
      alive = new Set([401]);
      stubScan(commands([[401, "claude --resume x"]]), { stdout: "", exitCode: 1 });

      expect(await scanAndKillOrphans()).toBe(0);
      expect(signals).toEqual([]);
    });

    test("an orphan that is already dead is not counted", async () => {
      // alive stays empty: terminateProcess reports not-alive.
      const goneCwd = join(agentsDir, "agent-gone", "repo");
      stubScan(commands([[501, "claude --resume x"]]), { stdout: lsofSet(501, goneCwd), exitCode: 0 });

      expect(await scanAndKillOrphans()).toBe(0);
      expect(signals).toEqual([]);
      expect(await Bun.file(logPath).text()).toContain("[terminate] outcome=not-alive label=lifecycle-orphan agent=agent-gone pid=501");
    });

    test("an empty snapshot returns zero and a failed snapshot throws without spawning lsof", async () => {
      stubScan([], { stdout: "", exitCode: 0 });
      expect(await scanAndKillOrphans()).toBe(0);
      stubScan(new Error("Cannot read process table"), { stdout: "", exitCode: 0 });
      await expect(scanAndKillOrphans()).rejects.toThrow("Cannot read process table");
      stubScan(commands([[1, "/sbin/launchd"], [2, "bun run test"]]), { stdout: "", exitCode: 0 });
      expect(await scanAndKillOrphans()).toBe(0);
      expect(listings).toBe(3);
      expect(calls).toEqual([]);
    });

    test("bun test whose cwd was deleted is killed, anywhere on disk", async () => {
      alive = new Set([601, 602]);
      // Outside any agents dir, and inside a deleted agent dir (no "claude" in
      // its command line, so only the bun test rule applies).
      const goneOutside = join(root, "deleted-checkout");
      const goneAgent = join(agentsDir, "agent-gone", "repo");
      stubScan(
        commands([[601, "/opt/homebrew/bin/bun test src/poller.test.ts"], [602, "bun test"]]),
        { stdout: `${lsofSet(601, goneOutside, 4242n)}\n${lsofSet(602, goneAgent, 4243n)}`, exitCode: 0 },
      );

      expect(await scanAndKillOrphans()).toBe(2);
      expect(signals).toEqual([
        { pid: 601, signal: "SIGTERM" },
        { pid: 602, signal: "SIGTERM" },
      ]);
      const log = await Bun.file(logPath).text();
      expect(log).toContain(
        "[terminate] outcome=term-exited label=lifecycle-orphan agent=<none> pid=601 tmux=<none> reason=bun-test-cwd-deleted",
      );
      expect(log).toContain(
        "[terminate] outcome=term-exited label=lifecycle-orphan agent=agent-gone pid=602 tmux=<none> reason=bun-test-cwd-deleted",
      );
    });

    test("bun test whose cwd still exists is left alone, with or without an inode from lsof", async () => {
      alive = new Set([701, 702, 703]);
      const checkout = join(root, "checkout");
      await mkdir(checkout, { recursive: true });
      const liveAgent = join(agentsDir, "agent-live", "repo");
      stubScan(
        commands([[701, "bun test"], [702, "bun test --watch"], [703, "/Users/me/.bun/bin/bun test x"]]),
        {
          stdout: [
            lsofSet(701, checkout, await inodeOf(checkout)),
            lsofSet(702, liveAgent, await inodeOf(liveAgent)),
            lsofSet(703, checkout, null),
          ].join("\n"),
          exitCode: 0,
        },
      );

      expect(await scanAndKillOrphans()).toBe(0);
      expect(signals).toEqual([]);
      expect(await Bun.file(logPath).exists()).toBe(false);
    });

    test("bun test whose cwd path was re-created as a new directory is killed", async () => {
      alive = new Set([801, 802]);
      // An agent re-created under the same name: the path exists, but it is a
      // new directory, not the one the process still has as its cwd.
      const recreated = join(agentsDir, "agent-live", "repo");
      // The path now names a file.
      const nowAFile = join(root, "was-a-dir");
      await Bun.write(nowAFile, "");
      stubScan(
        commands([[801, "bun test"], [802, "bun test"]]),
        {
          stdout: `${lsofSet(801, recreated, (await inodeOf(recreated)) + 1n)}\n${lsofSet(802, nowAFile, 1n)}`,
          exitCode: 0,
        },
      );

      expect(await scanAndKillOrphans()).toBe(2);
      const log = await Bun.file(logPath).text();
      expect(log).toContain("agent=agent-live pid=801 tmux=<none> reason=bun-test-cwd-replaced");
      expect(log).toContain("agent=<none> pid=802 tmux=<none> reason=bun-test-cwd-replaced");
    });

    test("bun test whose cwd cannot be checked (EACCES) is left alone", async () => {
      alive = new Set([851]);
      const inner = join(root, "locked", "inner");
      await mkdir(inner, { recursive: true });
      // Another inode than the real one: a stat that succeeded would kill it.
      const inode = (await inodeOf(inner)) + 1n;
      await chmod(join(root, "locked"), 0o000);
      await expect(stat(inner)).rejects.toMatchObject({ code: "EACCES" });
      stubScan(commands([[851, "bun test"]]), { stdout: lsofSet(851, inner, inode), exitCode: 0 });

      expect(await scanAndKillOrphans()).toBe(0);
      expect(signals).toEqual([]);
    });

    test("a cwd name lsof printed escaped is unknown: neither rule kills it", async () => {
      // The forms lsof prints (measured on macOS): `\xNN` for a non-ASCII byte
      // under LC_ALL=C, `^A` for a control character, `\\` for a backslash.
      // None of these spellings exists on disk, so without the check a stat
      // or readdir would call each live cwd deleted.
      const pids = [951, 952, 953, 954];
      alive = new Set(pids);
      const cafe = join(root, "café");
      await mkdir(cafe, { recursive: true });
      const inode = await inodeOf(cafe);
      const liveAgentRepo = join(root, "répo", ".itsybitsy", "agents", "agent-live", "repo");
      await mkdir(liveAgentRepo, { recursive: true });
      stubScan(
        commands([[951, "bun test"], [952, "bun test"], [953, "bun test"], [954, "claude --resume abc"]]),
        {
          stdout: [
            lsofSet(951, join(root, "caf\\xc3\\xa9"), inode),
            lsofSet(952, join(root, "ctl^Ax"), inode),
            lsofSet(953, join(root, "back\\\\slash"), inode),
            lsofSet(954, join(root, "r\\xc3\\xa9po", ".itsybitsy", "agents", "agent-live", "repo")),
          ].join("\n"),
          exitCode: 0,
        },
      );

      expect(await scanAndKillOrphans()).toBe(0);
      expect(signals).toEqual([]);
      expect(await Bun.file(logPath).exists()).toBe(false);
    });

    test("a bun test that ignores SIGTERM is escalated to SIGKILL", async () => {
      alive = new Set([901]);
      ignoresTerm = new Set([901]);
      stubScan(commands([[901, "bun test"]]), { stdout: lsofSet(901, join(root, "gone")), exitCode: 0 });

      expect(await scanAndKillOrphans()).toBe(1);
      expect(signals).toEqual([
        { pid: 901, signal: "SIGTERM" },
        { pid: 901, signal: "SIGKILL" },
      ]);
      expect(await Bun.file(logPath).text()).toContain(
        "[terminate] outcome=kill-exited label=lifecycle-orphan agent=<none> pid=901 tmux=<none> reason=bun-test-cwd-deleted",
      );
    });

    test("processes that are not bun test runs, with a deleted cwd outside agent dirs, are left alone", async () => {
      const pids = [1001, 1002, 1003, 1004, 1005, 1006, 1007];
      alive = new Set(pids);
      const gone = join(root, "gone");
      stubScan(
        commands([
          [1001, "bun run test"],
          [1002, "bash -c bun test"],
          [1003, "bunx test"],
          [1004, "node test"],
          [1005, "/usr/local/bin/not-bun test"],
          [1006, "bun"],
          // A claude process with a deleted cwd outside agent dirs.
          [1007, "claude --resume abc"],
        ]),
        { stdout: pids.map((p) => lsofSet(p, gone)).join("\n"), exitCode: 0 },
      );

      expect(await scanAndKillOrphans()).toBe(0);
      // Only the claude process is a candidate at all.
      expect(listings).toBe(1);
      expect(calls).toEqual([lsofArgv([1007])]);
      expect(signals).toEqual([]);
    });

    test("a claude process mentioning bun test is judged only by the claude rule", async () => {
      alive = new Set([1101, 1102]);
      const goneOutside = join(root, "gone");
      const goneAgent = join(agentsDir, "agent-gone", "repo");
      stubScan(
        commands([
          // Deleted cwd outside agent dirs: the claude rule leaves it alone,
          // and the "bun test" in its prompt does not make it a bun test run.
          [1101, "claude -p bun test is spinning"],
          // Deleted agent dir: the claude rule kills it.
          [1102, "claude --resume abc bun test"],
        ]),
        { stdout: `${lsofSet(1101, goneOutside)}\n${lsofSet(1102, goneAgent)}`, exitCode: 0 },
      );

      expect(await scanAndKillOrphans()).toBe(1);
      expect(signals).toEqual([{ pid: 1102, signal: "SIGTERM" }]);
      const log = await Bun.file(logPath).text();
      expect(log.trim().split("\n")).toHaveLength(1);
      expect(log).toContain("agent=agent-gone pid=1102 tmux=<none> reason=agent-dir-deleted");
    });
  });

  describe("isBunTestCommand", () => {
    const cases: Array<[string, boolean]> = [
      ["bun test", true],
      ["bun test src/a.test.ts --timeout 5000", true],
      ["/opt/homebrew/bin/bun test", true],
      ["  /Users/me/.bun/bin/bun   test  ", true],
      ["bun", false],
      ["bun run test", false],
      ["bun --bun test", false],
      ["bunx test", false],
      ["bash -c bun test", false],
      ["claude -p bun test", false],
      ["/usr/bin/bun-test test", false],
      ["bun tests", false],
      ["", false],
    ];
    test.each(cases)("%p → %p", (command, expected) => {
      expect(isBunTestCommand(command)).toBe(expected);
    });
  });
});
