import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFile, mkdir, symlink, unlink, utimes } from "node:fs/promises";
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
    const repo = await fixture.addRepo("alpha", { nickname: "Alpha on this machine" });
    const alias = join(fixture.root, "second-checkout-path");
    await symlink(repo, alias);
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
    await write(localFile, event(nativeId, "local-event", 4, alias));
    await write(join(external, "copy.jsonl"), event(nativeId, "local-event", 80, alias));
    await write(join(external, "unverified.jsonl"), event("imported-only", "imported-event", 30, alias));

    const scanned = await fixture.run(["usage", "scan", "--json", "--session-root", `claude=${external}`]);
    expect(scanned.exitCode).toBe(0);
    const report = JSON.parse(scanned.stdout);
    expect(report.usage).toContainEqual(expect.objectContaining({ owner: "standalone", tokens: expect.objectContaining({ output: 110 }) }));

    // Deliberately change the source after the scan. Publishing must use the committed read.
    await write(localFile, event(nativeId, "local-event", 500, alias));
    await unlink(alias);
    await fixture.writeRegistry({ repos: [] });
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
    expect(db.query("SELECT name, display_name FROM repos").get()).toEqual({ name: "alpha", display_name: "Alpha on this machine" });
    expect(db.query("SELECT s.session_id FROM sessions s JOIN repos r USING (repo_id) WHERE r.name = 'alpha' ORDER BY s.owner").all())
      .toEqual([{ session_id: id }, { session_id: nativeId }]);
    expect(db.query("SELECT sessions, metered_sessions FROM coverage WHERE harness = 'claude'").get())
      .toEqual({ sessions: 2, metered_sessions: 2 });
    const bytes = Buffer.from(await Bun.file(path).arrayBuffer());
    for (const text of [repo, fixture.home, external, "Private transcript content.", "Private agent prompt.", "imported-only", "parser_state"]) {
      expect(bytes.includes(text)).toBe(false);
    }

    // An already-committed Phase 1 index has no separate registry names.
    {
      using index = new Database(report.indexPath, { readwrite: true });
      index.exec("DROP TABLE repo_registry_names; PRAGMA user_version = 2");
    }
    expect((await fixture.run(["usage", "sync"])).exitCode).toBe(0);
    using legacy = new Database(path, { readonly: true, strict: true });
    expect(legacy.query("SELECT name, display_name FROM repos").get()).toEqual({
      name: "Alpha on this machine", display_name: "Alpha on this machine",
    });
  } finally {
    await fixture.cleanup();
  }
}, 15_000);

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

test("moving a transcript between scan roots preserves the origin of already observed history", async () => {
  const fixture = await createCliFixture();
  try {
    const oldHome = join(fixture.root, "old-claude");
    const newHome = join(fixture.root, "new-claude");
    const oldRoot = join(oldHome, "projects");
    const newRoot = join(newHome, "projects");
    const local = join(oldRoot, "local.jsonl");
    const imported = join(newRoot, "backup.jsonl");
    const event = (sessionId: string, output_tokens: number, id = sessionId) => ({
      type: "assistant", timestamp: "2026-11-02T01:00:00Z", sessionId,
      message: { id, model: "sonnet", stop_reason: "end_turn", usage: { output_tokens } },
    });
    const scan = async (home: string, backup: string) => {
      const result = await fixture.run(["usage", "scan", "--json", "--session-root", `claude=${backup}`], { env: { CLAUDE_CONFIG_DIR: home } });
      expect(result.exitCode).toBe(0);
    };
    const publishedTotal = async () => {
      expect((await fixture.run(["usage", "sync"])).exitCode).toBe(0);
      using db = new Database(publishedUsagePath(usageDirectory(fixture.home)), { readonly: true });
      return db.query("SELECT SUM(output) AS total FROM usage_events").get();
    };
    await write(local, event("local-session", 11));
    await write(imported, event("imported-session", 7));
    await scan(oldHome, newRoot);
    expect(await publishedTotal()).toEqual({ total: 11 });

    const touched = new Date("2026-11-03T01:00:00Z");
    await utimes(local, touched, touched);
    await scan(newHome, oldRoot);
    expect(await publishedTotal()).toEqual({ total: 11 });

    await appendFile(local, JSON.stringify(event("local-session", 13, "later-response")) + "\n");
    await scan(oldHome, newRoot);
    expect(await publishedTotal()).toEqual({ total: 24 });

    // Reparsing changes in either path should keep the last verified local
    // observation while the relocated import still has the same session ID.
    await write(local, event("local-session", 23));
    await write(imported, event("imported-session", 31));
    await scan(newHome, oldRoot);
    expect(await publishedTotal()).toEqual({ total: 24 });

    await write(imported, event("distinct-new-session", 13));
    await scan(newHome, oldRoot);
    expect(await publishedTotal()).toEqual({ total: 37 });
  } finally {
    await fixture.cleanup();
  }
}, 15_000);
