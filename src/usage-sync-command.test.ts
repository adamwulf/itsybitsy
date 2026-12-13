import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createCliFixture } from "./test-cli-runner";
import { publishedUsagePath, usageDirectory } from "./usage/snapshot";

async function write(path: string, data: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(path, JSON.stringify(data) + "\n");
}

test("the isolated CLI publishes only verified usage from the last committed scan", async () => {
  const fixture = await createCliFixture();
  try {
    const repo = await fixture.addRepo("alpha");
    const archive = join(repo, ".itsybitsy", "archive", "20261102-040000-review");
    const external = join(fixture.root, "backup");
    const claudeRoot = join(fixture.home, ".claude", "projects", "checkout");
    const id = "9bd8be73-7d03-4e24-9fad-c70069a46ba1";
    const nativeId = "deadcafe-0011-2233-4455-66778899aabb";
    const event = (sessionId: string, messageId: string, output: number, cwd: string) => ({
      type: "assistant", timestamp: "2026-11-02T01:00:00Z", sessionId, cwd,
      message: {
        id: messageId, model: "claude-sonnet-4-6", stop_reason: "end_turn",
        content: [{ type: "text", text: "Private transcript content." }],
        usage: { input_tokens: 0, output_tokens: output },
      },
    });
    await write(join(archive, "meta.json"), {
      id: "review", model: "claude:sonnet", session_id: id, transcript: { sessionId: id },
      created: "2026-11-01T05:30:00Z", agentType: "code-auditor", worker: true, prompt: "Private agent prompt.",
    });
    await write(join(archive, "transcript.jsonl"), event(id, "retained-event", 16, repo));
    const localFile = join(claudeRoot, nativeId + ".jsonl");
    await write(localFile, event(nativeId, "local-event", 4, fixture.home));
    await write(join(external, "copy.jsonl"), event(nativeId, "local-event", 80, fixture.home));
    await write(join(external, "unverified.jsonl"), event("imported-only", "imported-event", 30, fixture.home));

    const scanned = await fixture.run(["usage", "scan", "--json", "--session-root", `claude=${external}`]);
    expect(scanned.exitCode).toBe(0);
    const report = JSON.parse(scanned.stdout);
    expect(report.usage).toContainEqual(expect.objectContaining({ owner: "standalone", tokens: expect.objectContaining({ output: 110 }) }));

    // Deliberately change the source after the scan. Publishing must use the committed read.
    await write(localFile, event(nativeId, "local-event", 500, fixture.home));
    const sync = await fixture.run(["usage", "sync"]);
    expect(sync.stderr).toBe("");
    expect(sync.exitCode).toBe(0);
    expect(sync.stdout).toContain(`published (scan ${report.scan.completedAt})`);
    expect(sync.stdout).toContain("No paired peers.");

    const path = publishedUsagePath(usageDirectory(fixture.home));
    using db = new Database(path, { readonly: true, strict: true });
    expect(db.query("SELECT agent_id, declared_type, role FROM agents").all()).toEqual([
      { agent_id: "review", declared_type: "code-auditor", role: "worker" },
    ]);
    expect(db.query("SELECT session_id, owner FROM sessions ORDER BY owner").all()).toEqual([
      { session_id: id, owner: "agent" }, { session_id: nativeId, owner: "standalone" },
    ]);
    expect(db.query("SELECT SUM(output) AS output, MIN(input) AS input FROM usage_events").get()).toEqual({ output: 20, input: 0 });
    expect(db.query("SELECT repo_id FROM repos").get()).toEqual({ repo_id: expect.stringMatching(/^opaque:[0-9a-f]{64}$/) });
    expect(db.query("SELECT sessions, metered_sessions FROM coverage WHERE harness = 'claude'").get())
      .toEqual({ sessions: 2, metered_sessions: 2 });
    const bytes = Buffer.from(await Bun.file(path).arrayBuffer());
    for (const text of [repo, fixture.home, external, "Private transcript content.", "Private agent prompt.", "imported-only", "parser_state"]) {
      expect(bytes.includes(text)).toBe(false);
    }
  } finally {
    await fixture.cleanup();
  }
});

test("sync reports when the local index and peer endpoint are missing", async () => {
  const fixture = await createCliFixture();
  try {
    await write(join(fixture.home, ".itsybitsy", "peer", "peers.json"), [{ id: "a1".repeat(32), name: "Saved Phone" }]);
    const result = await fixture.run(["usage", "sync"]);
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain("no committed scan");
    expect(result.stdout).toContain("Saved Phone (a1a1a1a1a1): no ib watch holds this machine's peer endpoint");
    expect(await Bun.file(publishedUsagePath(usageDirectory(fixture.home))).exists()).toBe(false);
  } finally {
    await fixture.cleanup();
  }
});
