import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFile, mkdir, rename, rm, stat, unlink, utimes } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createCliFixture, type CliFixture } from "./test-cli-runner";
import { parseUsageScanArgs } from "./usage-command";
import { initialState, parseLine } from "./usage/parsers";
import { emptyDiagnostics } from "./usage/types";
import type { UsageReport } from "./usage/report";
import { publishedUsagePath, usageDirectory } from "./usage/snapshot";

// A single test can run several isolated scans, each in its own CLI process.
setDefaultTimeout(60_000);

const agentCreated = "2026-11-01T05:30:00Z";
const eventTime = "2026-11-02T01:00:00Z";
const sessionId = "9bd8be73-7d03-4e24-9fad-c70069a46ba1";
const line = (value: unknown) => JSON.stringify(value) + "\n";

async function write(path: string, contents: string | Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path, contents);
}

async function scan(fixture: CliFixture, args: string[] = [], env?: Record<string, string>): Promise<UsageReport> {
  const result = await fixture.run(["usage", "scan", "--json", ...args], { env });
  expect(result.stderr).toContain("Reconciling session ownership and usage");
  expect(result.exitCode).toBe(0);
  return JSON.parse(result.stdout);
}

function claude(id: string, output: number, cwd: string, session = sessionId) {
  return {
    type: "assistant", timestamp: eventTime, sessionId: session, cwd,
    message: {
      id, model: "claude-sonnet-4-6", stop_reason: "end_turn",
      usage: { input_tokens: 10, output_tokens: output, cache_read_input_tokens: 11, cache_creation_input_tokens: 2 },
    },
  };
}

describe("ib usage scan", () => {
  test("scans with --peers on an unpaired install before an endpoint owner exists", async () => {
    const fixture = await createCliFixture();
    try {
      const report = await scan(fixture, ["--peers"]);
      expect(report).toMatchObject({ peers: [], published: { scanCompletedAt: expect.any(String), fetchedAt: null } });
      expect(report).not.toHaveProperty("peerError");
      const help = await fixture.run(["usage", "scan", "--help"]);
      expect(help.stdout).toContain("--peers");
    } finally {
      await fixture.cleanup();
    }
  });

  test("each committed scan publishes it for paired peers and reports a failed publication", async () => {
    const fixture = await createCliFixture();
    try {
      const published = publishedUsagePath(usageDirectory(fixture.home));
      const plain = await fixture.run(["usage", "scan"]);
      expect(plain.exitCode).toBe(0);
      expect(plain.stdout).toContain("Published for paired peers (scan ");
      expect(await Bun.file(published).exists()).toBe(true);

      // A non-empty directory in place of the publication makes its rename fail.
      await rm(published);
      await write(join(published, "blocker"), "");
      const failed = await fixture.run(["usage", "scan", "--json"]);
      expect(failed.exitCode).toBe(1);
      const report = JSON.parse(failed.stdout);
      expect(report.window).toBeDefined();
      expect(report.publishError).toEqual(expect.any(String));
      expect(report).not.toHaveProperty("published");
    } finally {
      await fixture.cleanup();
    }
  });

  test("imports retained Claude copies through a configured Claude home and verifies archive identity", async () => {
    const fixture = await createCliFixture();
    try {
      const repo = await fixture.addRepo("alpha");
      const custom = join(fixture.root, "claude-config");
      const env = { CLAUDE_CONFIG_DIR: custom };
      const archive = join(repo, ".ittybitty", "archive", "20261102-040000-review");
      const transcript = join(archive, "transcript.jsonl");
      const cwd = join(repo, ".ittybitty", "agents", "review", "repo");
      const oldSession = "deadcafe-0011-2233-4455-66778899aabb";
      await write(join(archive, "meta.json"), line({
        id: "review", model: "claude:sonnet", session_id: oldSession, transcript: { sessionId },
        created: agentCreated, agentType: "code-auditor", worker: true, prompt: "Review the change.",
      }));
      const response = claude("archive-only", 16, cwd);
      await write(transcript, JSON.stringify(response));
      await write(join(fixture.home, ".claude", "projects", "default", "ignored.jsonl"),
        line(claude("outside-config", 90, repo, "different")));
      const first = await scan(fixture, [], env);
      expect(first.tokens.agent.output).toBe(16);
      expect(first.tokens.standalone.output).toBeNull();
      expect(first.usage).toMatchObject([{ agentType: "code-auditor", role: "worker" }]);
      expect(first.agents.reviewWorkloads).toEqual([{ kind: "reviewer", source: "assignment_inferred", count: 1 }]);

      const native = join(custom, "projects", "checkout", `${sessionId}.jsonl`);
      await write(native, line(response));
      const both = await scan(fixture, [], env);
      expect(both.files).toMatchObject({ new: 1, unchanged: 2 });
      expect(both.usage).toEqual(first.usage);
      const repeat = await scan(fixture, [], env);
      expect(repeat.files).toMatchObject({ new: 0, updated: 0, unchanged: 3 });
      expect(repeat.usage).toEqual(both.usage);

      await Bun.write(native, line(claude("archive-only", 4, cwd)));
      expect((await scan(fixture, [], env)).tokens.agent.output).toBe(4);
      await unlink(native);
      const retained = await scan(fixture, [], env);
      expect(retained.files.retained).toBe(1);
      expect(retained.tokens.agent.output).toBe(4);

      await Bun.write(transcript, line(claude("wrong-identity", 100, cwd, oldSession)));
      const mismatch = await scan(fixture, [], env);
      expect(mismatch.warnings).toContainEqual({ code: "unverified-archive-session", path: transcript });
      expect(mismatch.tokens.agent.output).toBe(4);
    } finally {
      await fixture.cleanup();
    }
  });

  test("deduplicates an archive-only agy conversation and distinguishes counter and date gaps", async () => {
    const fixture = await createCliFixture();
    try {
      const repo = await fixture.addRepo("alpha");
      const id = "aaabbbbb-1111-2222-3333-444444444444";
      const archive = join(repo, ".itsybitsy", "archive", "20261102-040000-agy");
      const file = join(archive, "transcript.jsonl");
      await write(join(archive, "meta.json"), line({ id: "agy", model: "agy:default", agy_conversation_id: id, created: agentCreated }));
      const step = { type: "PLANNER_RESPONSE", model: "gemini" };
      const contents = line({ ...step, step_index: 0, created_at: eventTime, output_tokens: 0 }) +
        line({ ...step, step_index: 1, created_at: eventTime }) +
        line({ ...step, step_index: 2, output_tokens: 3 });
      await write(file, contents);
      const first = await scan(fixture);
      expect(first.tokens.agent).toMatchObject({ input: null, output: 0 });
      expect(first.unbucketed.agent.output).toBe(3);
      expect(first.sessionCoverage).toEqual([
        { harness: "agy", firstObservedMonth: "2026-11", sessions: 1, withTokens: 1, withMissingCounters: 1 },
      ]);
      const native = join(fixture.home, ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs", "transcript_full.jsonl");
      await write(native, contents + line({ ...step, step_index: 1, created_at: eventTime, output_tokens: 0 }));
      const both = await scan(fixture);
      expect(both.tokens).toEqual(first.tokens);
      expect(both.sessionCoverage).toEqual([
        { harness: "agy", firstObservedMonth: "2026-11", sessions: 1, withTokens: 1, withMissingCounters: 0 },
      ]);
      await unlink(native);
      const repeat = await scan(fixture);
      expect(repeat.usage).toEqual(both.usage);
      expect(repeat.sessionCoverage).toEqual(both.sessionCoverage);
      await fixture.writeRegistry({ version: 1, repos: [] });
      await rm(repo, { recursive: true });
      const unregistered = await scan(fixture);
      expect(unregistered.usage).toEqual(both.usage);
      expect(unregistered.scope.repos).toMatchObject([{ registered: false, available: null }]);
      expect(unregistered.files.retained).toBe(3);
    } finally {
      await fixture.cleanup();
    }
  });

  test("uses a newer Claude copy and preserves the origin of responses from a copied prefix", async () => {
    const fixture = await createCliFixture();
    try {
      const repo = await fixture.addRepo("alpha");
      const parent = "cdcdcdcd-1111-2222-3333-444444444444";
      const archive = join(repo, ".itsybitsy", "archive", "20261102-040000-agent");
      const file = join(archive, "transcript.jsonl");
      await write(join(archive, "meta.json"), line({ id: "agent", session_id: sessionId, model: "claude:sonnet" }));
      await write(file, line(claude("copied-prefix", 7, repo, parent)) + line(claude("corrected", 16, repo)));
      const native = join(fixture.home, ".claude", "projects", "checkout", `${sessionId}.jsonl`);
      await write(native, line(claude("corrected", 4, repo)));
      const older = new Date("2026-11-02T03:00:00Z");
      const newer = new Date("2026-11-03T03:00:00Z");
      await utimes(file, older, older);
      await utimes(native, older, older);
      const ambiguous = await scan(fixture);
      expect(ambiguous.warnings).toContainEqual({ code: "conflicting-transcript-copy", path: file, count: 1 });
      await utimes(native, newer, newer);
      const first = await scan(fixture);
      expect(first.tokens.agent.output).toBe(4);
      expect(first.tokens.standalone.output).toBe(7);
      const scoped = await scan(fixture, ["--repo", "alpha"]);
      expect(scoped.tokens.standalone.output).toBe(7);
      const laterArchive = join(repo, ".itsybitsy", "archive", "20261103-040000-agent");
      await write(join(laterArchive, "meta.json"), await Bun.file(join(archive, "meta.json")).text());
      await write(join(laterArchive, "transcript.jsonl"), line(claude("corrected", 4, repo)));
      expect((await scan(fixture)).tokens).toEqual(first.tokens);
      await unlink(native);
      expect((await scan(fixture)).usage).toEqual(first.usage);
    } finally {
      await fixture.cleanup();
    }
  });

  test("a session that moved away with its agent is left out here, and counts again once the agent is back", async () => {
    const fixture = await createCliFixture();
    try {
      const repo = await fixture.addRepo("alpha");
      const archive = join(repo, ".itsybitsy", "archive", "20261102-040000-agent");
      await write(join(archive, "meta.json"), line({ id: "agent", session_id: sessionId, model: "claude:sonnet" }));
      const native = join(fixture.home, ".claude", "projects", "checkout", `${sessionId}.jsonl`);
      await write(native, line(claude("before-move", 9, repo)));
      expect((await scan(fixture)).tokens.agent.output).toBe(9);
      // Its copy here was retired once it moved: the session it took is counted where it went.
      await write(join(archive, "moved.json"), line({ version: 1, machine: "laptop-b", movedAt: "2026-11-02T04:00:00Z", sessionId }));
      expect((await scan(fixture)).tokens.agent.output).toBeNull();
      // Moved back here (a round trip): its newest record here is the live agent, and the session counts.
      await write(join(repo, ".itsybitsy", "agents", "agent", "meta.json"), line({ id: "agent", session_id: sessionId, model: "claude:sonnet", worktree: true }));
      expect((await scan(fixture)).tokens.agent.output).toBe(9);
    } finally {
      await fixture.cleanup();
    }
  });

  test("applies agy date and counter corrections against retained copies", async () => {
    const fixture = await createCliFixture();
    try {
      const repo = await fixture.addRepo("alpha");
      const archive = join(repo, ".itsybitsy", "archive", "20261102-040000-agent");
      const file = join(archive, "transcript.jsonl");
      await write(join(archive, "meta.json"), line({ id: "agent", agy_conversation_id: sessionId, model: "agy:default" }));
      const native = join(fixture.home, ".gemini", "antigravity-cli", "brain", sessionId, ".system_generated", "logs", "transcript_full.jsonl");
      const step = (step_index: number, created_at: string, output_tokens?: number) =>
        line({ type: "PLANNER_RESPONSE", model: "gemini", step_index, created_at, output_tokens });
      const december = "2026-12-02T01:00:00Z";
      await write(file, step(0, eventTime, 7));
      await write(native, step(0, eventTime, 7));
      expect((await scan(fixture)).tokens.agent.output).toBe(7);
      await Bun.write(native, step(0, december, 7));
      const dated = await scan(fixture, ["--since", "2026-12-01"]);
      expect(dated.tokens.agent.output).toBe(7);
      expect(dated.sessionCoverage).toMatchObject([{ firstObservedMonth: "2026-12", withTokens: 1 }]);
      await Bun.write(native, step(0, december) + step(1, december, 2));
      const corrected = await scan(fixture);
      expect(corrected.tokens.agent.output).toBe(2);
      expect(corrected.sessionCoverage).toMatchObject([{ firstObservedMonth: "2026-12", withTokens: 1, withMissingCounters: 1 }]);
      await unlink(native);
      const retained = await scan(fixture);
      expect(retained.tokens).toEqual(corrected.tokens);
      expect(retained.sessionCoverage).toEqual(corrected.sessionCoverage);

      await unlink(corrected.indexPath);
      await write(native, step(0, december) + step(1, december, 2));
      const before = new Date("2026-11-02T01:00:00Z");
      const after = new Date(december);
      await utimes(file, before, before);
      await utimes(native, after, after);
      const fresh = await scan(fixture);
      expect(fresh.tokens).toEqual(corrected.tokens);
      expect(fresh.sessionCoverage).toEqual(corrected.sessionCoverage);
    } finally {
      await fixture.cleanup();
    }
  });

  test("keeps agy workspace hints tied to the store containing the transcript", async () => {
    const fixture = await createCliFixture();
    try {
      const alpha = await fixture.addRepo("alpha");
      const beta = await fixture.addRepo("beta");
      const local = join(fixture.home, ".gemini", "antigravity-cli", "brain");
      const backup = join(fixture.root, "backup", "brain");
      await write(join(local, sessionId, ".system_generated", "logs", "transcript_full.jsonl"),
        line({ type: "PLANNER_RESPONSE", step_index: 0, created_at: eventTime, output_tokens: 7 }));
      await mkdir(backup, { recursive: true });
      const summarize = (root: string, workspace: string) => {
        const db = new Database(join(dirname(root), "conversation_summaries.db"));
        try {
          db.exec("CREATE TABLE conversation_summaries(conversation_id TEXT, workspace_uris TEXT, parent_conversation_id TEXT)");
          db.query("INSERT INTO conversation_summaries VALUES (?, ?, NULL)").run(sessionId, JSON.stringify([pathToFileURL(workspace).href]));
        } finally {
          db.close();
        }
      };
      summarize(backup, beta);
      const backupArgs = ["--session-root", `agy=${backup}`];
      const unrelated = await scan(fixture, backupArgs);
      expect(unrelated.usage).toMatchObject([{ repoId: null, tokens: { output: 7 } }]);
      expect((await scan(fixture, ["--repo", "beta", ...backupArgs])).tokens.standalone.output).toBeNull();
      summarize(local, alpha);
      const before = await scan(fixture, ["--repo", "alpha"]);
      expect(before.tokens.standalone.output).toBe(7);
      const imported = await scan(fixture, ["--repo", "alpha", ...backupArgs]);
      expect(imported.usage).toEqual(before.usage);
      expect((await scan(fixture, ["--repo", "alpha"])).usage).toEqual(before.usage);
    } finally {
      await fixture.cleanup();
    }
  });

  test("preserves a newer archive measurement of zero over a retained agy record without counters", async () => {
    const fixture = await createCliFixture();
    try {
      const repo = await fixture.addRepo("alpha");
      const archive = join(repo, ".itsybitsy", "archive", "20261102-040000-agent");
      const file = join(archive, "transcript.jsonl");
      const native = join(fixture.home, ".gemini", "antigravity-cli", "brain", sessionId, ".system_generated", "logs", "transcript_full.jsonl");
      const step = { type: "PLANNER_RESPONSE", model: "gemini", step_index: 0, created_at: eventTime };
      await write(native, line(step));
      const before = new Date("2026-11-02T01:00:00Z");
      const after = new Date("2026-11-02T04:00:00Z");
      await utimes(native, before, before);
      expect((await scan(fixture)).tokens.standalone.output).toBeNull();
      await unlink(native);

      await write(join(archive, "meta.json"), line({ id: "agent", agy_conversation_id: sessionId, model: "agy:default" }));
      await write(file, line({ ...step, output_tokens: 0 }));
      await utimes(file, after, after);
      const retired = await scan(fixture);
      expect(retired.tokens.agent.output).toBe(0);
      expect(retired.sessionCoverage).toMatchObject([{ withTokens: 1, withMissingCounters: 0 }]);
      expect((await fixture.run(["usage", "sync"])).exitCode).toBe(0);
      using snapshot = new Database(publishedUsagePath(usageDirectory(fixture.home)), { readonly: true });
      expect(snapshot.query("SELECT metered_sessions, sessions_missing_counters FROM coverage WHERE harness = 'agy'").get())
        .toEqual({ metered_sessions: 1, sessions_missing_counters: 0 });
      expect((await scan(fixture)).usage).toEqual(retired.usage);
    } finally {
      await fixture.cleanup();
    }
  });

  test("reconciles compressed Codex agent archives through provider switches and forks", async () => {
    const fixture = await createCliFixture();
    try {
      const repo = await fixture.addRepo("alpha");
      const archive = join(repo, ".itsybitsy", "archive", "20261102-040000-codex");
      const file = join(archive, "transcript.jsonl.zst");
      await write(join(archive, "meta.json"), line({
        id: "codex", model: "codex:o3", transcript: { sessionId }, agentType: "manager", created: agentCreated,
      }));
      const codex = (type: string, payload: object, timestamp = eventTime) => line({ type, timestamp, payload });
      const cwd = join(repo, ".itsybitsy", "agents", "codex", "repo");
      const request = (thread_id: string, response_id: string, output_tokens: number, model: string, timestamp?: string) =>
        codex("token_usage_record", { thread_id, response_id, usage: { output_tokens }, model }, timestamp);
      const meta = codex("session_meta", { id: sessionId, cwd, model_provider: "openai" });
      const openai = request(sessionId, "first", 7, "o3");
      const switched = codex("event_msg", { type: "thread_settings_applied", thread_id: sessionId,
        thread_settings: { model_provider_id: "itsybitsy_lmstudio", model: "local" } });
      const local = request(sessionId, "second", 4, "local");
      const native = join(fixture.home, ".codex", "sessions", "rollout.jsonl");
      const quota = codex("event_msg", { type: "token_count", info: null, rate_limits: { primary: { used_percent: 2 } } });
      await write(file, Bun.zstdCompressSync(meta + openai + switched + local + quota));
      await write(native, meta + openai + switched + local + quota);
      const december = "2026-12-02T01:00:00Z";
      await write(join(fixture.home, ".codex", "sessions", "fork.jsonl"),
        codex("session_meta", { id: "fork", cwd: repo, model_provider: "sakana", forked_from_id: sessionId }, december) +
        openai + request("fork", "third", 2, "fugu-model", december));
      const both = await scan(fixture);
      expect(both.tokens.agent.output).toBe(11);
      expect(both.tokens.standalone.output).toBe(2);
      expect(both.sessionCoverage).toEqual([
        { firstObservedMonth: "2026-11", harness: "codex", sessions: 1, withTokens: 1, withMissingCounters: 0 },
        { firstObservedMonth: "2026-12", harness: "codex", sessions: 1, withTokens: 1, withMissingCounters: 0 },
      ]);
      expect((await scan(fixture, ["--since", "2026-12-01"])).sessionCoverage).toEqual(both.sessionCoverage.slice(1));
      expect(both.usage).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: "manager", provider: "openai", model: "o3" }),
        expect.objectContaining({ role: "manager", provider: "lmstudio", model: "local" }),
        expect.objectContaining({ provider: "fugu", model: "fugu-model" }),
      ]));
      await unlink(native);
      expect((await scan(fixture)).usage).toEqual(both.usage);
      const repeat = await scan(fixture);
      expect(repeat.files).toMatchObject({ updated: 0, new: 0, unchanged: 3, retained: 1 });
      expect(repeat.usage).toEqual(both.usage);
    } finally {
      await fixture.cleanup();
    }
  });

  test("includes verified Codex coordinators and keeps older system-workspace sessions unresolved", async () => {
    const fixture = await createCliFixture();
    try {
      const repo = await fixture.addRepo("alpha");
      const system = join(fixture.home, ".itsybitsy");
      const marker = join(system, "coordinator-codex-session.json");
      const repoId = "cdcdcdcd-1111-2222-3333-444444444444";
      const olderId = "acacacac-1111-2222-3333-444444444444";
      const standaloneId = "bcbcbcbc-1111-2222-3333-444444444444";
      const childId = "aeaeaeae-1111-2222-3333-444444444444";
      await fixture.addAgent(repo, "alpha", {
        worktree: false, agentType: "repo-coordinator", worker: false, created: agentCreated,
        model: "codex:o3", transcript: { sessionId: repoId },
      });
      for (const [id, cwd, output] of [
        [sessionId, system, 8], [olderId, system, 3], [repoId, repo, 5], [standaloneId, repo, 2], [childId, system, 4],
      ] as const) {
        await write(join(fixture.home, ".codex", "sessions", `${id}.jsonl`),
          line({ type: "session_meta", timestamp: eventTime, payload: {
            id, cwd, model_provider: "openai", ...(id === childId && { parent_thread_id: sessionId }),
          } }) +
          line({ type: "token_usage_record", timestamp: eventTime, payload: {
            thread_id: id, response_id: "response", model: "o3", usage: { output_tokens: output },
          } }));
      }
      const unresolved = await scan(fixture);
      expect(unresolved.scope.systemCoordinator).toBe(true);
      expect(unresolved.tokens.agent.output).toBe(5);
      expect(unresolved.tokens.unresolved.output).toBe(15);
      expect(unresolved.tokens.standalone.output).toBe(2);

      await write(marker, line({ sessionId, model: "codex:o3", launchId: olderId, hookReady: true, capturedAt: Date.now() }));
      const verified = await scan(fixture);
      expect(verified.files).toEqual({ new: 0, updated: 0, unchanged: 6, unreadable: 0, retained: 0 });
      expect(verified.tokens.agent.output).toBe(17);
      expect(verified.tokens.unresolved.output).toBe(3);
      expect(verified.usage).toEqual(expect.arrayContaining([
        expect.objectContaining({ owner: "agent", role: "coordinator", agentType: "system-coordinator", tokens: expect.objectContaining({ output: 12 }) }),
        expect.objectContaining({ owner: "agent", role: "coordinator", agentType: "repo-coordinator", tokens: expect.objectContaining({ output: 5 }) }),
      ]));
      await write(marker, line({ sessionId: olderId, model: "codex:o3", launchId: olderId, hookReady: true, capturedAt: Date.now() }));
      expect((await scan(fixture)).tokens.agent.output).toBe(20);
      await unlink(marker);
      const retained = await scan(fixture);
      expect(retained.tokens.agent.output).toBe(20);
      expect(retained.tokens.unresolved.output).toBeNull();
      expect((await scan(fixture, ["--repo", "alpha"])).tokens.agent.output).toBe(5);
      const db = new Database(retained.indexPath, { readonly: true });
      try {
        expect(db.query("SELECT attribution FROM sessions WHERE session_id = ?").get(repoId)).toEqual({ attribution: "session_id" });
        expect(db.query("SELECT attribution FROM sessions WHERE session_id = ?").get(childId)).toEqual({ attribution: "parent_session" });
      } finally {
        db.close();
      }
    } finally {
      await fixture.cleanup();
    }
  });

  test("backfills operational roles from retained v1 observations", async () => {
    const fixture = await createCliFixture();
    try {
      const repo = await fixture.addRepo("alpha");
      const agent = await fixture.addAgent(repo, "auditor", { agentType: "worker", prompt: "Review this change." });
      const first = await scan(fixture);
      await unlink(join(agent.agentDir, "meta.json"));
      expect((await scan(fixture)).files.retained).toBe(1);
      const db = new Database(first.indexPath);
      try {
        db.exec(`
          PRAGMA user_version = 1;
          UPDATE sources SET parser_version = 3, agent = json_set(json_remove(agent, '$.reviewWorkload'),
            '$.role', 'reviewer', '$.roleSource', 'assignment_inferred') WHERE kind = 'agent';
          UPDATE agents SET role = 'reviewer', role_source = 'assignment_inferred',
            observation = json_set(json_remove(observation, '$.reviewWorkload'), '$.role', 'reviewer', '$.roleSource', 'assignment_inferred');
        `);
        const backfill = await scan(fixture);
        expect(backfill.files.updated).toBe(0);
        expect(backfill.agents.effectiveRole).toEqual({ worker: 1 });
        expect(backfill.agents.reviewWorkloads).toEqual([{ kind: "reviewer", source: "assignment_inferred", count: 1 }]);
        expect(db.query("SELECT declared_type, role FROM agents").get()).toEqual({ declared_type: "worker", role: "worker" });
      } finally {
        db.close();
      }
    } finally {
      await fixture.cleanup();
    }
  });

  test("validates dates, timezones, roots and missing operands", async () => {
    expect(parseUsageScanArgs(["--since", "2024-02-29"]).since).toBe("2024-02-29");
    expect(() => parseUsageScanArgs(["--since", "2026-02-29"])).toThrow("valid YYYY-MM-DD");
    expect(() => parseUsageScanArgs(["--repo", "--json"])).toThrow("requires a value");
    expect(() => parseUsageScanArgs(["--timezone", "US/Centralish"])).toThrow("Invalid IANA");
    expect(() => parseUsageScanArgs(["--session-root", "unknown=/tmp"])).toThrow("requires claude=");
    const fixture = await createCliFixture();
    try {
      const invalid = await fixture.run(["usage", "scan", "--json", "--unknown"]);
      expect(invalid.exitCode).toBe(1);
      expect(invalid.stdout).toBe("");
      expect(invalid.stderr).toContain("Unknown usage scan argument");
      expect(await Bun.file(join(fixture.home, ".itsybitsy", "usage", "index.sqlite")).exists()).toBe(false);
      const help = await fixture.run(["usage", "scan", "--help"]);
      expect(help.stdout).toContain("Usage: ib usage scan");
    } finally {
      await fixture.cleanup();
    }
  });

  test("merges archived snapshots and rehires, scopes cohorts and retains expiring transcripts", async () => {
    const fixture = await createCliFixture();
    try {
      const repo = await fixture.addRepo("alpha");
      const another = await fixture.addRepo("beta");
      await Bun.write(join(repo, ".itsybitsy", "repo-id"), "fe281a54\n");
      const meta = {
        id: "same", session_id: sessionId, created: agentCreated, queue_key: "machine/alpha/same", model: "claude:sonnet",
        agentType: "worker", prompt: "Review agent alpha's changes and report findings.",
      };
      const live = await fixture.addAgent(repo, "same", meta);
      await fixture.addAgent(another, "same", { created: agentCreated, worker: true, prompt: "Implement the fix and review your diff." });
      const archiveKey = "20261102-040000-same";
      await write(join(repo, ".ittybitty", "archive", archiveKey, "meta.json"), line(meta));
      await write(join(repo, ".ittybitty", "archive", archiveKey, "retirement.json"), line({ agentId: "same", retiredAt: eventTime }));
      await write(join(repo, ".itsybitsy", "archive", "20261103-040000-same", "meta.json"), line(meta));
      await mkdir(join(repo, ".itsybitsy", "agents", "missing"));
      const project = join(fixture.home, ".claude", "projects", "folder");
      const transcript = join(project, `${sessionId}.jsonl`);
      const response = claude("msg_one", 8, live.sessionCwd);
      const child = claude("msg_child", 4, live.sessionCwd);
      await write(transcript, line(claude("msg_one", 0, live.sessionCwd)) + "broken\n" + line(response) + JSON.stringify(claude("msg_two", 7, live.sessionCwd)));
      await write(join(project, sessionId, "subagents", "agent-abcd.jsonl"), line(child));
      await write(join(project, "standalone.jsonl"), line(claude("msg_standalone", 9, repo, "standalone")));
      await write(join(project, "copied.jsonl"), line(response));

      const first = await scan(fixture);
      expect(first.agents.total).toBe(2);
      expect(first.agents.effectiveRole).toEqual({ worker: 2 });
      expect(first.agents.reviewWorkloads).toEqual([{ kind: "reviewer", source: "assignment_inferred", count: 1 }]);
      expect(first.tokens.agent).toMatchObject({ input: 46, output: 12 });
      expect(first.tokens.standalone.output).toBe(9);
      expect(first.warnings).toContainEqual({ code: "missing-meta", path: join(repo, ".itsybitsy", "agents", "missing", "meta.json") });
      expect(first.warnings.some(warning => warning.code === "malformed")).toBe(true);
      expect((await stat(first.indexPath)).mode & 0o777).toBe(0o600);
      const second = await scan(fixture);
      expect(second.files).toMatchObject({ new: 0, updated: 0, unchanged: first.files.new });
      expect(second.usage).toEqual(first.usage);

      const cutoff = await scan(fixture, ["--repo", "alpha", "--since", "2026-11-02", "--timezone", "UTC"]);
      expect(cutoff.agents.total).toBe(0);
      expect(cutoff.tokens.agent.output).toBe(12);
      const central = await scan(fixture, ["--repo", "alpha", "--since", "2026-11-02"]);
      expect(central.tokens.agent.output).toBeNull();
      await appendFile(transcript, "\n");
      const grown = await scan(fixture);
      expect(grown.files.updated).toBe(1);
      expect(grown.tokens.agent.output).toBe(19);

      const newLocation = join(project, "moved.jsonl");
      await rename(transcript, newLocation);
      await write(join(project, "older-backup.jsonl"), line(claude("msg_two", 7, live.sessionCwd)));
      const moved = await scan(fixture);
      expect(moved.files).toMatchObject({ new: 2, retained: 1 });
      expect(moved.tokens).toEqual(grown.tokens);
      await Bun.write(newLocation, line(response) + line(claude("msg_two", 3, live.sessionCwd)));
      const corrected = await scan(fixture);
      expect(corrected.files.updated).toBe(1);
      expect(corrected.tokens.agent.output).toBe(15);
      await unlink(newLocation);
      const expired = await scan(fixture, ["--rescan"]);
      expect(expired.files.retained).toBe(2);
      expect(expired.tokens).toEqual(corrected.tokens);

      const db = new Database(expired.indexPath, { readonly: true });
      try {
        const agent = db.query<{ observation: string }, []>("SELECT observation FROM agents WHERE repo_id = 'fe281a54'").get()!;
        const snapshots = JSON.parse(agent.observation).observations;
        expect(snapshots.map((snapshot: { agent: { archiveTimeSource: string } }) => snapshot.agent.archiveTimeSource).sort())
          .toEqual(["folder", "manifest", null].sort());
        expect(agent.observation).not.toContain(meta.prompt);
      } finally {
        db.close();
      }
    } finally {
      await fixture.cleanup();
    }
  });

  test("reports cache counters and the latest recorded Claude estimate per session", async () => {
    const fixture = await createCliFixture();
    try {
      const repo = await fixture.addRepo("alpha");
      const other = await fixture.addRepo("beta");
      const agent = await fixture.addAgent(repo, "costed", { session_id: sessionId, created: agentCreated });
      const project = join(fixture.home, ".claude", "projects", "folder");
      const transcript = join(project, `${sessionId}.jsonl`);
      const firstResponse = line(claude("first", 8, agent.sessionCwd));
      const cost = (estimatedUsd: number, session = sessionId) => line({
        type: "cost-state", sessionId: session, totalCostUSD: estimatedUsd, hasUnknownModelCost: false,
        modelUsage: {
          "claude-sonnet-4-6": { costUSD: estimatedUsd, cacheCreationEphemeral5mInputTokens: 3, cacheCreationEphemeral1hInputTokens: 1 },
        },
      });
      await write(transcript, firstResponse + cost(1.25));
      const first = await scan(fixture);
      expect(first.claudeCostEstimates.sessions).toMatchObject([{ sessionId, owner: "agent", estimatedUsd: 1.25 }]);
      const summary = await fixture.run(["usage", "scan"]);
      expect(summary.exitCode).toBe(0);
      expect(summary.stdout).toContain("23 input · 8 output · 11 cache read · 2 cache write");
      expect(summary.stdout).toContain("— input · — output · — cache read · — cache write");

      const later = "2026-11-03T01:00:00.000Z";
      await appendFile(transcript, line({ ...claude("later", 7, agent.sessionCwd), timestamp: later }) + cost(3.5) + cost(3.5));
      await write(join(project, "old-copy.jsonl"), firstResponse + cost(1.25));
      await write(join(project, "forked.jsonl"), line(claude("forked", 2, repo, "forked")) + cost(3.5));
      await write(join(project, "zero.jsonl"), line(claude("zero", 0, other, "zero")) + cost(0, "zero"));

      const latest = await scan(fixture);
      expect(latest.claudeCostEstimates.period).toBe("session-lifetime");
      expect(latest.claudeCostEstimates.sessions).toMatchObject([
        { sessionId, owner: "agent", estimatedUsd: 3.5, through: later, hasUnknownModelCost: false,
          byModel: [{ model: "claude-sonnet-4-6", estimatedUsd: 3.5, cacheWrite5m: 3, cacheWrite1h: 1 }] },
        { sessionId: "zero", owner: "standalone", estimatedUsd: 0 },
      ]);
      const scoped = await scan(fixture, ["--repo", "alpha", "--since", "2026-11-04"]);
      expect(scoped.tokens.agent.output).toBeNull();
      expect(scoped.claudeCostEstimates.sessions.map(session => session.estimatedUsd)).toEqual([3.5]);

      // Simulate an existing index whose parser never imported cost-state records.
      const db = new Database(first.indexPath);
      try {
        db.query("UPDATE sources SET parser_version = 3, parser_state = json_remove(parser_state, '$.claudeCost') WHERE path = ?")
          .run(transcript);
        db.query("UPDATE sessions SET observation = json_remove(observation, '$.claudeCost') WHERE session_id = ?")
          .run(sessionId);
      } finally {
        db.close();
      }
      expect((await scan(fixture)).claudeCostEstimates).toEqual(latest.claudeCostEstimates);

      await Bun.write(transcript, firstResponse + cost(1.25));
      expect((await scan(fixture)).claudeCostEstimates).toEqual(latest.claudeCostEstimates);
      await unlink(transcript);
      expect((await scan(fixture)).claudeCostEstimates).toEqual(latest.claudeCostEstimates);
    } finally {
      await fixture.cleanup();
    }
  });

  test("indexes Codex partial histories, deltas and model switches alongside metered and unmetered agy sessions", async () => {
    const fixture = await createCliFixture();
    try {
      const repo = await fixture.addRepo("alpha");
      const codex = await fixture.addAgent(repo, "local", {
        model: "lmstudio:local-model", codex_session_id: sessionId, created: agentCreated, agentType: "worker",
        prompt: "Review agent X's changes and implement the fix.",
      });
      const agy = await fixture.addAgent(repo, "agy", { model: "agy:default", agy_conversation_id: "agy-one", created: agentCreated });
      await write(join(agy.agentDir, "prompt.txt"), "Audit agent X's changes.");
      await fixture.addAgent(repo, "agy-unmetered", {
        model: "agy:default", agy_conversation_id: "agy-two", created: agentCreated, agentType: "reviewer",
      });
      const base = join(fixture.root, "relocated-codex");
      const timestamp = (second: number) => `2026-11-02T01:00:${String(second).padStart(2, "0")}Z`;
      const codexLine = (second: number, type: string, payload: unknown) => line({ timestamp: timestamp(second), type, payload });
      const usage = (second: number, input: number, output: number, lastInput?: number, lastOutput?: number) =>
        codexLine(second, "event_msg", {
          type: "token_count", info: {
            total_token_usage: { input_tokens: input, output_tokens: output },
            ...(lastInput !== undefined && { last_token_usage: { input_tokens: lastInput, output_tokens: lastOutput } }),
          },
        });
      await write(join(base, `rollout-${sessionId}.jsonl`),
        codexLine(0, "session_meta", { id: sessionId, cwd: codex.sessionCwd, model_provider: "itsybitsy_lmstudio" }) +
        codexLine(1, "turn_context", { model: "model-a" }) +
        usage(2, 100, 10, 20, 2) +
        usage(3, 100, 10, 20, 2) +
        codexLine(4, "turn_context", { model: "model-b" }) +
        usage(5, 130, 13, 30, 3) +
        usage(6, 4, 1, 4, 1));
      await write(join(base, "fork.jsonl"),
        codexLine(10, "session_meta", { id: "fork", cwd: repo, model_provider: "sakana", forked_from_id: sessionId }) +
        usage(11, 4, 1, 4, 1) +
        codexLine(11, "event_msg", { type: "thread_settings_applied", thread_id: "fork" }) +
        codexLine(11, "turn_context", { model: "model-c" }) +
        usage(12, 4, 1, 4, 1) +
        usage(13, 5, 2, 1, 1));
      const agyRoot = join(fixture.home, ".gemini", "antigravity-cli", "brain");
      const planner = (step_index: number, model: string, tokens = {}) =>
        line({ type: "PLANNER_RESPONSE", step_index, created_at: eventTime, model, ...tokens });
      const metered = planner(0, "gemini", { input_tokens: 2, output_tokens: 0, cache_read_tokens: 8 });
      await write(join(agyRoot, "agy-one", ".system_generated", "logs", "transcript_full.jsonl"), metered + metered);
      await write(join(agyRoot, "agy-two", ".system_generated", "logs", "transcript_full.jsonl"), planner(0, "gemini"));
      await write(join(agyRoot, "agy-three", ".system_generated", "logs", "transcript_full.jsonl"), planner(0, "gemini"));
      const summaries = new Database(join(dirname(agyRoot), "conversation_summaries.db"));
      try {
        summaries.exec("CREATE TABLE conversation_summaries(conversation_id TEXT, workspace_uris TEXT, parent_conversation_id TEXT)");
        summaries.query("INSERT INTO conversation_summaries VALUES (?, ?, ?)").run(
          "agy-three", JSON.stringify([pathToFileURL(repo).href]), "agy-one",
        );
        summaries.query("INSERT INTO conversation_summaries VALUES (?, ?, ?)").run("agy-summary-only", "[]", null);
      } finally {
        summaries.close();
      }
      await write(join(fixture.home, ".cache", "lm-studio", "conversations", "chat.conversation.json"), "private conversation");
      await write(join(fixture.home, ".cache", "lm-studio", "server-logs", "2026-11", "2026-11-02.log"), "private server log");
      const report = await scan(fixture, ["--session-root", `codex=${base}`]);

      expect(report.tokens.agent).toMatchObject({ input: 64, output: 6, cacheRead: 8 });
      expect(report.tokens.standalone).toMatchObject({ input: 1, output: 1 });
      expect(report.unbucketed.agent).toMatchObject({ input: 80, output: 8 });
      expect(report.usage.filter(row => row.harness === "codex").map(row => row.model).sort())
        .toEqual(["model-a", "model-b", "model-c", "unknown"]);
      expect(report.usage.find(row => row.model === "model-c")?.provider).toBe("fugu");
      expect(report.harnessCoverage).toContainEqual({ harness: "agy", provider: "google", agents: 2, matched: 2, withTokens: 1 });
      expect(report.sessionCoverage).toContainEqual({
        harness: "agy", firstObservedMonth: null, sessions: 1, withTokens: 0, withMissingCounters: 0,
      });
      expect(report.harnessCoverage).toContainEqual({ harness: "codex", provider: "lmstudio", agents: 1, matched: 1, withTokens: 1 });
      expect(report.agents.effectiveRole).toEqual({ worker: 1, unknown: 2 });
      expect(report.agents.reviewWorkloads).toEqual(expect.arrayContaining([
        { kind: "mixed", source: "assignment_inferred", count: 1 },
        { kind: "reviewer", source: "assignment_inferred", count: 1 },
        { kind: "reviewer", source: "declared_type", count: 1 },
      ]));
      expect(report.attribution.unknownMachine).toBe(1);
      expect(report.inventory.lmStudio).toEqual({ conversations: 1, serverLogs: 1 });
    } finally {
      await fixture.cleanup();
    }
  });

  test("preserves the prior observations and cursor when index publication fails", async () => {
    const fixture = await createCliFixture();
    try {
      const repo = await fixture.addRepo("alpha");
      const agent = await fixture.addAgent(repo, "agent", { model: "claude:sonnet", session_id: sessionId, created: agentCreated });
      const transcript = join(fixture.home, ".claude", "projects", "repo", `${sessionId}.jsonl`);
      await write(transcript, line(claude("first", 1, agent.sessionCwd)));
      const first = await scan(fixture);
      await appendFile(transcript, line(claude("second", 2, agent.sessionCwd)));
      const db = new Database(first.indexPath);
      try {
        const oldOffset = db.query<{ offset: number }, []>("SELECT offset FROM sources WHERE kind = 'claude'").get();
        db.exec("CREATE TRIGGER fail_publication BEFORE INSERT ON usage_events BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
        const failure = await fixture.run(["usage", "scan", "--json"]);
        expect(failure.exitCode).toBe(1);
        expect(failure.stdout).toBe("");
        expect(failure.stderr).toContain("fixture failure");
        expect(db.query("SELECT output FROM usage_events").all()).toEqual([{ output: 1 }]);
        expect(db.query("SELECT offset FROM sources WHERE kind = 'claude'").get()).toEqual(oldOffset);
        db.exec("DROP TRIGGER fail_publication");
      } finally {
        db.close();
      }
      const retried = await scan(fixture);
      expect(retried.tokens.agent.output).toBe(3);
      expect(retried.files.updated).toBe(1);
    } finally {
      await fixture.cleanup();
    }
  });

  test("retains corrupt source history and keeps reused agent and repo identities distinct", async () => {
    const fixture = await createCliFixture();
    try {
      const repo = await fixture.addRepo("alpha");
      const stableId = join(repo, ".itsybitsy", "repo-id");
      await Bun.write(stableId, "aaaaaaaa");
      const agent = await fixture.addAgent(repo, "reused", { session_id: sessionId, created: agentCreated });
      const transcript = join(fixture.home, ".claude", "projects", "repo", `${sessionId}.jsonl`);
      const prefix = line(claude("old-message", 0, agent.sessionCwd));
      await write(transcript, prefix + line(claude("old-message", 2, agent.sessionCwd)) +
        line(claude("also-retained", 3, agent.sessionCwd)));
      expect((await scan(fixture)).tokens.agent.output).toBe(5);
      await Bun.write(transcript, prefix);
      expect((await scan(fixture)).tokens.agent.output).toBe(5);
      await Bun.write(transcript, line(claude("old-message", 2, agent.sessionCwd)) +
        line(claude("also-retained", 4, agent.sessionCwd)));
      expect((await scan(fixture)).tokens.agent.output).toBe(6);
      await Bun.write(transcript, "{broken\n");
      expect((await scan(fixture)).tokens.agent.output).toBe(6);
      await unlink(transcript);
      await fixture.addAgent(repo, "reused", { session_id: "new-session", created: "2026-11-03T00:00:00Z" });
      const reused = await scan(fixture);
      expect(reused.agents.total).toBe(2);
      expect(reused.tokens.agent.output).toBe(6);
      await Bun.write(stableId, "bbbbbbbb");
      const recreated = await scan(fixture);
      expect(recreated.agents.total).toBe(3);
      expect(recreated.tokens.agent.output).toBe(6);
      expect(recreated.scope.repos).toMatchObject([{ id: "bbbbbbbb", registered: true }, { id: "aaaaaaaa", registered: false }]);
      expect((await scan(fixture, ["--repo", "alpha"])).tokens.agent.output).toBeNull();
      await fixture.writeRegistry({ version: 1, repos: [] });
      const unregistered = await scan(fixture);
      expect(unregistered.tokens.agent.output).toBe(6);
      expect(unregistered.agents.total).toBe(3);
      expect(unregistered.scope.repos.every(repo => !repo.registered)).toBe(true);
      const db = new Database(recreated.indexPath, { readonly: true });
      try {
        expect(db.query("SELECT repo_id, COUNT(*) AS count FROM agents GROUP BY repo_id ORDER BY repo_id").all())
          .toEqual([{ repo_id: "aaaaaaaa", count: 2 }, { repo_id: "bbbbbbbb", count: 1 }]);
      } finally {
        db.close();
      }
    } finally {
      await fixture.cleanup();
    }
  });

  test("reconciles shortened Codex copies with owned requests and resumed providers", async () => {
    const fixture = await createCliFixture();
    try {
      const repo = await fixture.addRepo("alpha");
      const codex = join(fixture.home, ".codex");
      const stamp = (minute: number) => `2026-11-02T01:${String(minute).padStart(2, "0")}:00Z`;
      const meta = line({ type: "session_meta", timestamp: stamp(0), payload: { id: sessionId, cwd: repo, model_provider: "openai" } });
      const context = line({ type: "turn_context", timestamp: stamp(1), payload: { model: "openai-model" } });
      const snapshot = (minute: number, total: number, last: number) => line({
        type: "event_msg", timestamp: stamp(minute), payload: { type: "token_count", info: {
          total_token_usage: { input_tokens: total }, last_token_usage: { input_tokens: last },
        } },
      });
      await write(join(codex, "sessions", "original.jsonl"), meta + context + snapshot(2, 100, 100));
      const resume = line({ type: "event_msg", timestamp: stamp(3), payload: {
        type: "thread_settings_applied", thread_settings: { model_provider_id: "sakana", model: "fugu-model" },
      } });
      const owned = line({ type: "token_usage_record", timestamp: stamp(4), payload: {
        thread_id: sessionId, response_id: "request-one", usage: { input_tokens: 30 },
        thread_token_usage: { input_tokens: 30 },
      } });
      const short = join(codex, "archived_sessions", "short.jsonl");
      await write(short, meta + context + resume + snapshot(5, 130, 30));
      const copied = await scan(fixture);
      expect(copied.tokens.standalone.input).toBe(130);
      expect(copied.unbucketed.standalone.input).toBeNull();
      await Bun.write(short, meta + context + resume + snapshot(4, 130, 30) + snapshot(6, 160, 30) + owned.trimEnd());
      const authoritative = await scan(fixture);
      expect(authoritative.tokens.standalone.input).toBe(160);
      expect(authoritative.unbucketed.standalone.input).toBeNull();
      expect(authoritative.usage.find(row => row.model === "fugu-model")).toMatchObject({
        provider: "fugu", tokens: { input: 60 },
      });
    } finally {
      await fixture.cleanup();
    }
  });

  test("keeps identified last-request fields across sparse Codex checkpoints", () => {
    const state = initialState("codex", `${sessionId}.jsonl`);
    const diagnostics = emptyDiagnostics();
    const parseSnapshot = (sequence: number, total: object, last: object) => parseLine("codex", line({
      type: "event_msg", timestamp: `2026-11-02T01:00:0${sequence}Z`, payload: {
        type: "token_count", response_id: `request-${sequence}`,
        info: { total_token_usage: total, last_token_usage: last },
      },
    }), state, diagnostics);
    const first = { input_tokens: 100, output_tokens: 10 };
    expect(parseSnapshot(1, first, first).map(event => event.output)).toEqual([10]);
    expect(parseSnapshot(2, { input_tokens: 130 }, { input_tokens: 30, output_tokens: 5 })
      .map(event => event.output)).toEqual([5]);
    expect(parseSnapshot(3, { input_tokens: 150, output_tokens: 18 }, { input_tokens: 20, output_tokens: 3 })
      .map(event => event.output)).toEqual([3]);
  });

  test("removes superseded anonymous Codex deltas even when the correction records a repeat", async () => {
    const fixture = await createCliFixture();
    try {
      const source = join(fixture.home, ".codex", "sessions", "rollout.jsonl");
      const header = line({ type: "session_meta", timestamp: agentCreated, payload: { id: sessionId, model_provider: "openai" } });
      const checkpoint = (second: number, total: number, last: number) => line({
        type: "event_msg", timestamp: `2026-11-02T01:00:0${second}Z`,
        payload: { type: "token_count", info: {
          total_token_usage: { input_tokens: total }, last_token_usage: { input_tokens: last },
        } },
      });
      const prefix = header + checkpoint(1, 100, 100);
      await write(source, prefix + checkpoint(2, 150, 20));
      const first = await scan(fixture);
      expect(first.tokens.standalone.input).toBe(120);
      expect(first.unbucketed.standalone.input).toBe(30);
      await write(join(fixture.home, ".codex", "archived_sessions", "backup.jsonl"),
        prefix + checkpoint(2, 150, 20));
      expect((await scan(fixture)).unbucketed.standalone.input).toBe(30);
      await Bun.write(source, prefix + checkpoint(2, 120, 20));
      const corrected = await scan(fixture);
      expect(corrected.tokens.standalone.input).toBe(120);
      expect(corrected.unbucketed.standalone.input).toBeNull();
      await Bun.write(source, prefix + checkpoint(2, 100, 100));
      expect((await scan(fixture)).tokens.standalone.input).toBe(100);
    } finally {
      await fixture.cleanup();
    }
  });
});
