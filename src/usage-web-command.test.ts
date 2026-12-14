import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Peer } from "./peers/store";
import { createCliFixture, runInertEntryPoint } from "./test-cli-runner";
import { serveUsageWeb } from "./usage-web-command";
import { migrateUsageIndex, openUsageIndex } from "./usage/index";
import { peerUsagePath } from "./usage/peer-cache";
import { SYSTEM_REPO_ID } from "./usage/report";
import { publishUsageSnapshot, publishedUsagePath, usageDirectory, usageIndexPath, verifyReceivedUsage } from "./usage/snapshot";
import { parseWebUsageQuery, queryWebUsage, USAGE_PAGE_SIZE } from "./usage/web-query";
import type { WebUsageResult } from "./usage/web-contract";

const scanTime = "2026-11-03T12:00:00.000Z";
const fetchedTime = "2026-11-04T12:00:00.000Z";
const peer = (prefix: string, name: string): Peer => ({ id: prefix.repeat(32), name, pairedAt: scanTime });
const parse = (params: Record<string, string> = {}) => parseWebUsageQuery(new URLSearchParams(params));

async function seedUsage(dir: string, name: string, input: number) {
  using db = await openUsageIndex(usageIndexPath(dir));
  migrateUsageIndex(db);
  db.transaction(() => {
    db.exec(`
      INSERT INTO repo_history VALUES ('same-id', '/private/alpha', 'Studio checkout', 1),
        ('other-repo', '/private/beta', 'Studio checkout', 1);
      INSERT INTO repo_registry_names VALUES ('other-repo', 'beta');
      INSERT INTO agents VALUES
        ('same-agent', 'machine', 'same-id', 'review', '2026-10-01T00:00:00.000Z', 'codex', 'openai',
          'configured-model', 'code-auditor', 'worker', 'declared_type', '{}'),
        ('system-agent', 'machine', '${SYSTEM_REPO_ID}', '@system', NULL, 'codex', 'openai',
          'configured-model', 'system-coordinator', 'coordinator', 'coordinator_identity', '{}');
    `);
    db.query("INSERT INTO repo_registry_names VALUES ('same-id', ?)").run(name);
    const session = db.query(`
      INSERT INTO sessions VALUES (?, 'machine', ?, 'openai', ?, ?, ?, ?, '{"sources":[]}', 'hash')
    `);
    session.run("same-session", "codex", "same-session-id", "same-id", "same-agent", "exact");
    session.run("other-session", "codex", "other-session-id", "other-repo", null, "cwd");
    session.run("system-session", "codex", "system-session-id", SYSTEM_REPO_ID, "system-agent", "exact");
    session.run("unknown-session", "agy", "unknown-session-id", null, null, "ambiguous");
    session.run("no-event", "agy", "no-event-id", null, null, "unknown");
    const event = db.query(`
      INSERT INTO usage_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', '[]', ?, ?)
    `);
    const add = (key: string, time: string | null, count: number, model = "observed-model", provider: string | null = "fugu",
      uncertain = 0, uncertainOwner = 0) => event.run("same-session", key, time, model, count, count * 2, count, null,
        count, uncertain, provider, uncertainOwner);
    add("before", "2026-11-01T04:59:59.999Z", 90);
    add("first", "2026-11-01T05:00:00.000Z", input);
    add("last", "2026-11-02T05:59:59.999Z", 2);
    add("after", "2026-11-02T06:00:00.000Z", 90);
    add("other-model", "2026-11-01T12:00:00.000Z", 80, "another-model");
    add("other-provider", "2026-11-01T12:00:00.000Z", 70, "observed-model", null);
    add("unknown-date", null, 3);
    add("uncertain-date", "2026-11-01T12:00:00.000Z", 4, "observed-model", "fugu", 1);
    add("uncertain-owner", "2026-11-01T12:00:00.000Z", 60, "observed-model", "fugu", 0, 1);
    event.run("other-session", "other-repo", "2026-11-01T12:00:00.000Z", "observed-model", 50, 0, null, null, null, 0, "fugu", 0);
    event.run("system-session", "system", "2026-11-01T12:00:00.000Z", "unknown", 0, 0, null, null, null, 0, null, 0);
    event.run("unknown-session", "missing", "2026-11-01T12:00:00.000Z", "unknown", null, null, null, null, null, 0, null, 0);
    event.run("unknown-session", "zero", "2026-11-02T12:00:00.000Z", "unknown", 0, 0, null, null, null, 0, null, 0);
    event.run("unknown-session", "output-only", "2026-11-02T12:01:00.000Z", "unknown", null, 3, null, null, null, 0, null, 0);
    for (let index = 0; index <= USAGE_PAGE_SIZE; index++) {
      const id = `extra-${index}`;
      session.run(id, "claude", id, null, null, "unknown");
      event.run(id, "response", "2026-11-01T12:00:00.000Z", "sonnet", 1, 0, null, null, null, 0, "anthropic", 0);
    }
    db.query("INSERT INTO scan_runs VALUES (1, ?, '{}', '{}', '[]')").run(scanTime);
  })();
}

test("usage web reads the committed index plus each currently paired offline snapshot", async () => {
  const fixture = await createCliFixture();
  try {
    const local = usageDirectory(fixture.home);
    const laptop = peer("ab", "Laptop");
    const other = peer("cd", "Laptop");
    const removed = peer("ef", "Removed");
    const absent = peer("ee", "No cache");
    await seedUsage(local, "Alpha", 10);
    await mkdir(join(local, "peers"), { recursive: true });
    for (const [device, name, tokens] of [[laptop, "alpha", 20], [other, "ALPHA", 30], [removed, "alpha", 99]] as const) {
      const dir = join(fixture.root, device.id);
      await seedUsage(dir, name, tokens);
      expect(await publishUsageSnapshot(dir)).toEqual({ scanCompletedAt: scanTime, fetchedAt: null });
      const path = peerUsagePath(device.id, local);
      await Bun.write(path, Bun.file(publishedUsagePath(dir)));
      await verifyReceivedUsage(path, fetchedTime);
    }
    let paired = [laptop, other, absent];
    const read = (params: Record<string, string>) => queryWebUsage(parse(params), local, async () => paired);
    const filters = {
      start: "2026-11-01", end: "2026-11-01", harness: "codex", model: "observed-model",
      agentType: "code-auditor", role: "worker", repo: "/alpha", provider: "fugu", owner: "agent",
    };
    const combined = await read(filters);
    const machineKeys = ["local", `peer:${laptop.id}`, `peer:${other.id}`];
    const individual: WebUsageResult[] = [];
    for (const [index, machine] of machineKeys.entries()) {
      const perMachine = await read({ ...filters, machine });
      individual.push(perMachine);
      expect(perMachine.sessionCount).toBe(1);
      expect(perMachine.totals.dated.tokens.input).toBe(12 + index * 10);
      expect(perMachine.totals.undated.tokens.input).toBe(7);
      expect(perMachine.sessions[0]?.key[0]).toBe(machine);
      expect(perMachine.sources.map(source => source.id)).toEqual([machine]);
    }
    expect(combined.timezone).toBe("America/Chicago");
    expect(combined.sessionCount).toBe(3);
    expect(new Set(combined.sessions.map(session => JSON.stringify(session.key))).size).toBe(3);
    expect(new Set(combined.sessions.map(session => JSON.stringify(session.repoKey))).size).toBe(3);
    expect(combined.sessions.every(session => session.sessionId === "same-session-id")).toBe(true);
    expect(combined.options.repo.map(option => option.value).sort()).toEqual(["/@system", "/alpha", "/beta", "unknown"]);
    expect(combined.options.repo.find(option => option.value === "/alpha")?.label).toBe("Studio checkout (Alpha)");
    expect(combined.options.model.map(option => option.value)).not.toContain("configured-model");
    expect(combined.sources.map(({ name, status, freshness }) => [name, status, freshness])).toEqual([
      ["This install", "ready", { scanCompletedAt: scanTime, fetchedAt: null }],
      ["Laptop (ababababab)", "ready", { scanCompletedAt: scanTime, fetchedAt: fetchedTime }],
      ["Laptop (cdcdcdcdcd)", "ready", { scanCompletedAt: scanTime, fetchedAt: fetchedTime }],
      ["No cache", "no-cache", null],
    ]);
    expect(combined.totals.dated).toEqual({
      events: 6, missing: 0, missingInput: 0, missingOutput: 0,
      tokens: { input: 66, output: 132, cacheRead: 66, cacheWrite: null, reasoning: 66 },
    });
    expect(combined.totals.undated.tokens.input).toBe(21);
    expect(combined.daily).toEqual([{ day: "2026-11-01", ...combined.totals.dated }]);
    expect(combined.breakdown).toEqual([{ value: "observed-model", label: "observed-model", ...combined.totals }]);
    for (const period of ["dated", "undated"] as const) {
      for (const field of ["input", "output", "cacheRead", "reasoning"] as const) {
        expect(combined.totals[period].tokens[field])
          .toBe(individual.reduce((sum, result) => sum + result.totals[period].tokens[field]!, 0));
      }
      expect(combined.sessions.reduce((sum, session) => sum + (session[period].tokens.input ?? 0), 0))
        .toBe(combined.totals[period].tokens.input!);
    }
    expect((await read({ ...filters, timezone: "UTC" })).totals.dated.tokens.input).toBe(330);

    const unresolved = await read({ ...filters, role: "unknown", agentType: "unknown", owner: "unresolved" });
    expect(unresolved.totals.dated.tokens.input).toBe(180);
    expect(unresolved.sessions[0]?.owners).toEqual(["unresolved"]);
    const beta = await read({ repo: "/beta", owner: "standalone", group: "repo" });
    expect(beta.breakdown[0]?.value).toBe("/beta");
    expect(beta.totals.dated.tokens.input).toBe(150);

    const zero = await read({ repo: "/@system", role: "coordinator", agentType: "system-coordinator" });
    expect(zero.totals.dated.tokens.input).toBe(0);
    expect(zero.totals.dated.missing).toBe(0);
    const missing = await read({ harness: "agy", repo: "unknown", start: "2026-11-01", end: "2026-11-01" });
    expect(missing.totals.dated.tokens.input).toBeNull();
    expect(missing.daily[0]?.missing).toBe(3);
    expect(missing.sessionCount).toBe(3);
    const partial = await read({ harness: "agy", machine: "local", start: "2026-11-02", end: "2026-11-02" });
    const mixed = {
      events: 2, missing: 0, missingInput: 1, missingOutput: 0,
      tokens: { input: 0, output: 3, cacheRead: null, cacheWrite: null, reasoning: null },
    };
    expect(partial.totals.dated).toEqual(mixed);
    expect(partial.daily).toEqual([{ day: "2026-11-02", ...mixed }]);
    expect(partial.breakdown[0]?.dated).toEqual(mixed);
    expect(partial.sessions[0]?.dated).toEqual(mixed);
    expect((await read({ harness: "agy" })).sessionsWithoutEvents).toBe(3);
    const empty = await read({ model: "no matching model" });
    expect(empty.totals.dated).toMatchObject({ events: 0, tokens: { input: null, output: null } });
    expect(empty.daily).toEqual([]);
    expect(empty.sessions).toEqual([]);

    const first = await read({ harness: "claude", machine: "local" });
    const last = await read({ harness: "claude", machine: "local", page: "2" });
    expect(first.sessions).toHaveLength(USAGE_PAGE_SIZE);
    expect(last.sessions).toHaveLength(1);
    expect(last.totals).toEqual(first.totals);
    expect(first.sessions.map(row => row.key)).not.toContainEqual(last.sessions[0]?.key);

    const peerFile = Bun.file(peerUsagePath(laptop.id, local));
    const bytes = new Uint8Array(await peerFile.arrayBuffer());
    paired = [other];
    expect((await read(filters)).totals.dated.tokens.input).toBe(44);
    expect(new Uint8Array(await peerFile.arrayBuffer())).toEqual(bytes);
    expect(await Bun.file(publishedUsagePath(local)).exists()).toBe(false);
  } finally {
    await fixture.cleanup();
  }
});

test("usage web serves bundled assets and a read-only loopback API with no scan", async () => {
  const fixture = await createCliFixture();
  const dir = usageDirectory(fixture.home);
  const { server, url } = serveUsageWeb(0, query => queryWebUsage(query, dir, async () => []));
  try {
    expect(server.url.hostname).toBe("127.0.0.1");
    const response = await fetch(server.url);
    const html = await response.text();
    expect(html).toContain("<h1>Usage history</h1>");
    const script = /src="([^"]+\.js)"/.exec(html)?.[1];
    const stylesheet = /href="([^"]+\.css)"/.exec(html)?.[1];
    expect(script).toBeDefined();
    expect(stylesheet).toBeDefined();
    expect(await (await fetch(new URL(script!, server.url))).text()).toContain("/api/usage?");
    expect(await (await fetch(new URL(stylesheet!, server.url))).text()).toContain(".filter-grid");

    const api = new URL("/api/usage", server.url);
    expect((await fetch(api)).status).toBe(401);
    expect((await fetch(api, { headers: { Authorization: "Bearer wrong-token" } })).status).toBe(401);
    expect(html).not.toContain(url.hash.slice(1));
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}` };
    const result = await fetch(api, { headers });
    expect(result.headers.get("cache-control")).toBe("no-store");
    const data = await result.json() as WebUsageResult;
    expect(data.sources[0]?.status).toBe("no-scan");
    expect(data.sessionCount).toBe(0);
    const invalid = await fetch(new URL("/api/usage?start=2026-02-29", server.url), { headers });
    expect(invalid.status).toBe(400);
    expect((await fetch(api, { headers: { ...headers, Origin: "https://other.example" } })).status).toBe(403);
    expect((await fetch(api, { headers: { ...headers, Host: "rebound.example" } })).status).toBe(403);
    expect((await fetch(api, { headers: { ...headers, "Sec-Fetch-Site": "cross-site" } })).status).toBe(403);
    expect((await fetch(api, { headers, method: "POST" })).status).toBe(404);
    expect(await Bun.file(usageIndexPath(dir)).exists()).toBe(false);
    expect(await Bun.file(publishedUsagePath(dir)).exists()).toBe(false);
  } finally {
    await server.stop(true);
    await fixture.cleanup();
  }
});

test("usage web CLI help and invalid query parameters", async () => {
  const help = await runInertEntryPoint("index.ts", ["usage", "web", "--help"]);
  expect(help.exitCode).toBe(0);
  expect(help.stdout).toContain("Usage: ib usage web");
  expect(() => parse({ start: "2026-12-01", end: "2026-11-30" })).toThrow("on or before");
  expect(() => parse({ timezone: "invalid/timezone" })).toThrow("IANA timezone");
  expect(() => parse({ page: "-1" })).toThrow("positive page");
});
