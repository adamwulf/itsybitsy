import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFile, mkdir, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { createCliFixture, type CliFixture } from "./test-cli-runner";
import { parseUsageScanArgs } from "./usage-command";
import { initialState, parseLine } from "./usage/parsers";
import { emptyDiagnostics } from "./usage/types";
import type { UsageReport } from "./usage/report";

const agentCreated = "2026-11-01T05:30:00Z";
const eventTime = "2026-11-02T01:00:00Z";
const sessionId = "9bd8be73-7d03-4e24-9fad-c70069a46ba1";
const line = (value: unknown) => JSON.stringify(value) + "\n";

async function write(path: string, contents: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path, contents);
}

async function scan(fixture: CliFixture, args: string[] = []): Promise<UsageReport> {
  const result = await fixture.run(["usage", "scan", "--json", ...args]);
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
      expect(first.agents.effectiveRole).toEqual({ reviewer: 1, worker: 1 });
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
      expect(report.harnessCoverage).toContainEqual({ harness: "codex", provider: "lmstudio", agents: 1, matched: 1, withTokens: 1 });
      expect(report.agents.effectiveRole).toEqual({ unknown: 1, reviewer: 2 });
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
      expect(recreated.agents.total).toBe(1);
      expect(recreated.tokens.agent.output).toBeNull();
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
