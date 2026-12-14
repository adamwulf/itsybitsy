import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Peer } from "./peers/store";
import { createCliFixture, runInertEntryPoint } from "./test-cli-runner";
import { parseUsageWebArgs, serveUsageWeb } from "./usage-web-command";
import { migrateUsageIndex, openUsageIndex } from "./usage/index";
import { peerUsagePath } from "./usage/peer-cache";
import { PRICING_AS_OF } from "./usage/pricing";
import { SYSTEM_REPO_ID } from "./usage/report";
import { publishUsageSnapshot, publishedUsagePath, usageDirectory, usageIndexPath, verifyReceivedUsage } from "./usage/snapshot";
import { parseWebUsageQuery, queryWebUsage, USAGE_PAGE_SIZE, USAGE_SERIES_LIMIT } from "./usage/web-query";
import { periodOrdinal, periodStart, type Bucket, type WebUsageResult } from "./usage/web-contract";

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

// The seeded models have no list price, so their buckets carry no cost.
const unpricedCost = { input: null, output: null, cacheRead: null, cacheWrite: null };

function sumBuckets(buckets: Bucket[]): Bucket {
  const sum: Bucket = {
    events: 0, missing: 0, missingInput: 0, missingOutput: 0,
    tokens: { input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: null },
    cost: { ...unpricedCost }, unpriced: 0,
  };
  for (const bucket of buckets) {
    sum.events += bucket.events;
    sum.missing += bucket.missing;
    sum.missingInput += bucket.missingInput;
    sum.missingOutput += bucket.missingOutput;
    sum.unpriced += bucket.unpriced;
    for (const field of ["input", "output", "cacheRead", "cacheWrite", "reasoning"] as const) {
      const value = bucket.tokens[field];
      if (value !== null) sum.tokens[field] = (sum.tokens[field] ?? 0) + value;
    }
    for (const field of ["input", "output", "cacheRead", "cacheWrite"] as const) {
      const value = bucket.cost[field];
      if (value !== null) sum.cost[field] = (sum.cost[field] ?? 0) + value;
    }
  }
  return sum;
}

test("usage periods start on the day, the Monday of the week, or the first of the month", () => {
  expect(periodStart("2026-12-13", "day")).toBe("2026-12-13");
  expect(periodStart("2026-12-13", "week")).toBe("2026-12-07");
  expect(periodStart("2026-12-14", "week")).toBe("2026-12-14");
  expect(periodStart("2026-01-01", "week")).toBe("2025-12-29");
  expect(periodStart("2024-02-29", "month")).toBe("2024-02-01");
  expect(periodStart("1970-01-01", "week")).toBe("1969-12-29");
  expect(periodOrdinal("2026-12-14", "day") - periodOrdinal("2026-12-13", "day")).toBe(1);
  expect(periodOrdinal("2026-01-05", "week") - periodOrdinal("2025-12-29", "week")).toBe(1);
  expect(periodOrdinal("1970-01-05", "week") - periodOrdinal("1969-12-29", "week")).toBe(1);
  expect(periodOrdinal("2027-01-01", "month") - periodOrdinal("2026-12-01", "month")).toBe(1);
});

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
      cost: unpricedCost, unpriced: 6,
    });
    expect(combined.unit).toBe("tokens");
    expect(combined.pricing.unpriced).toEqual([{ model: "observed-model", events: 12 }]);
    expect(combined.totals.undated.tokens.input).toBe(21);
    expect(combined.interval).toBe("day");
    expect(combined.periods).toEqual([{ start: "2026-11-01", ...combined.totals.dated }]);
    expect(combined.options.machine).toEqual([
      { value: `peer:${laptop.id}`, label: "Laptop (ababababab)" },
      { value: `peer:${other.id}`, label: "Laptop (cdcdcdcdcd)" },
      { value: `peer:${absent.id}`, label: "No cache (no snapshot)" },
      { value: "local", label: "This install" },
    ]);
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
    expect(missing.periods[0]?.missing).toBe(3);
    expect(missing.sessionCount).toBe(3);
    const partial = await read({ harness: "agy", machine: "local", start: "2026-11-02", end: "2026-11-02" });
    const mixed = {
      events: 2, missing: 0, missingInput: 1, missingOutput: 0,
      tokens: { input: 0, output: 3, cacheRead: null, cacheWrite: null, reasoning: null },
      cost: unpricedCost, unpriced: 2,
    };
    expect(partial.totals.dated).toEqual(mixed);
    expect(partial.periods).toEqual([{ start: "2026-11-02", ...mixed }]);
    expect(partial.breakdown[0]?.dated).toEqual(mixed);
    expect(partial.sessions[0]?.dated).toEqual(mixed);
    expect((await read({ harness: "agy" })).sessionsWithoutEvents).toBe(3);
    const empty = await read({ model: "no matching model" });
    expect(empty.totals.dated).toMatchObject({ events: 0, tokens: { input: null, output: null } });
    expect(empty.periods).toEqual([]);
    expect(empty.sessions).toEqual([]);

    // America/Chicago days: Sat 2026-10-31, Sun 11-01 and Mon 11-02. Weeks start on Monday.
    const byDay = await read({ machine: "local" });
    expect(byDay.periods.map(period => period.start)).toEqual(["2026-10-31", "2026-11-01", "2026-11-02"]);
    for (const [interval, starts] of [["week", ["2026-10-26", "2026-11-02"]], ["month", ["2026-10-01", "2026-11-01"]]] as const) {
      const grouped = await read({ machine: "local", interval });
      expect(grouped.interval).toBe(interval);
      expect(grouped.periods.map(period => period.start)).toEqual([...starts]);
      expect(grouped.periods).toEqual(starts.map(start => ({
        start, ...sumBuckets(byDay.periods.filter(day => periodStart(day.start, interval) === start)),
      })));
      expect(grouped.totals).toEqual(byDay.totals);
      expect(grouped.breakdown).toEqual(byDay.breakdown);
      expect(grouped.sessions).toEqual(byDay.sessions);
    }
    const agyWeeks = await read({ harness: "agy", machine: "local", interval: "week" });
    expect(agyWeeks.periods.map(({ start, tokens }) => [start, tokens.input, tokens.output]))
      .toEqual([["2026-10-26", null, null], ["2026-11-02", 0, 3]]);
    expect((await read({ harness: "agy", machine: "local", interval: "month" })).periods).toEqual([{
      start: "2026-11-01", events: 3, missing: 1, missingInput: 2, missingOutput: 1,
      tokens: { input: 0, output: 3, cacheRead: null, cacheWrite: null, reasoning: null },
      cost: unpricedCost, unpriced: 2,
    }]);

    const total = await read({ ...filters, interval: "total", split: "machine" });
    expect(total.split?.dimension).toBe("machine");
    expect(total.split?.series).toEqual([
      { value: `peer:${other.id}`, label: "Laptop (cdcdcdcdcd)" },
      { value: `peer:${laptop.id}`, label: "Laptop (ababababab)" },
      { value: "local", label: "This install" },
    ]);
    expect(total.periods).toEqual([{
      start: "total", ...combined.totals.dated, parts: [individual[2]!, individual[1]!, individual[0]!].map(one => one.totals.dated),
    }]);
    expect(total.totals).toEqual(combined.totals);
    expect(total.breakdown).toEqual(combined.breakdown);
    const harnesses = await read({ machine: "local", split: "harness" });
    for (const [index, period] of harnesses.periods.entries()) {
      expect(sumBuckets(period.parts!.filter(part => part !== null))).toEqual(sumBuckets([byDay.periods[index]!]));
    }
    // 2026-10-31 has only codex events, so the other series have no bar there.
    expect(harnesses.periods[0]?.parts?.filter(part => part !== null)).toHaveLength(1);
    expect(byDay.split).toBeNull();

    // Several values of one filter widen it, and the split charts just those.
    const two: [string, string][] = [["machine", "local"], ["model", "observed-model"], ["model", "another-model"], ["split", "model"]];
    const picked = await queryWebUsage(parseWebUsageQuery(new URLSearchParams(two)), local, async () => paired);
    expect(picked.split?.series.map(series => series.value).sort()).toEqual(["another-model", "observed-model"]);
    expect(picked.breakdown.map(row => row.value).sort()).toEqual(["another-model", "observed-model"]);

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

test("usage web combines split series beyond the limit into Other", async () => {
  const fixture = await createCliFixture();
  try {
    const dir = usageDirectory(fixture.home);
    await seedUsage(dir, "Alpha", 10);
    {
      using db = await openUsageIndex(usageIndexPath(dir));
      const event = db.query(`
        INSERT INTO usage_events VALUES ('other-session', ?, '2026-11-01T12:00:00.000Z', ?, ?, 0, NULL, NULL, NULL, 0, '{}', '[]', 'fugu', 0)
      `);
      for (let index = 1; index <= USAGE_SERIES_LIMIT; index++) event.run(`model-${index}`, `model-${index}`, 1000 * index);
    }
    const data = await queryWebUsage(parse({ split: "model", interval: "total" }), dir, async () => []);
    expect(data.split?.series).toHaveLength(USAGE_SERIES_LIMIT);
    expect(data.split?.series[0]).toEqual({ value: "model-8", label: "model-8" });
    expect(data.split?.series.at(-1)).toEqual({ value: null, label: `Other (${data.breakdown.length - USAGE_SERIES_LIMIT + 1})` });
    expect(sumBuckets(data.periods[0]!.parts!.filter(part => part !== null))).toEqual(sumBuckets([data.totals.dated]));
  } finally {
    await fixture.cleanup();
  }
});

test("usage web prices each event by its model and ranks by the chosen unit", async () => {
  const fixture = await createCliFixture();
  try {
    const dir = usageDirectory(fixture.home);
    await seedUsage(dir, "Alpha", 10);
    {
      using db = await openUsageIndex(usageIndexPath(dir));
      const event = db.query(`
        INSERT INTO usage_events VALUES ('other-session', ?, '2026-11-01T12:00:00.000Z', ?, ?, ?, ?, ?, NULL, 0, '{}', '[]', ?, 0)
      `);
      // Opus 5.5: 50k uncached × $4 + 900k reads × $0.20 + 50k writes × $5 = $0.63 input, 10k × $20 = $0.20 output.
      event.run("opus", "claude-opus-5-5", 1_000_000, 10_000, 900_000, 50_000, "anthropic");
      // GPT-6.2 Sol: 200k uncached × $2 + 2.8M cached × $0.10 = $0.68 input, 5k × $10 = $0.05 output.
      event.run("sol", "gpt-6.2-sol", 3_000_000, 5_000, 2_800_000, 0, "openai");
      // A local model has the most tokens and costs nothing.
      event.run("local", "qwen/qwen4-35b-a3b", 5_000_000, 1_000, null, null, "lmstudio");
    }
    // The seeded "other-repo" event (observed-model, 50 input) has no list price.
    const read = (params: Record<string, string>) => queryWebUsage(parse({ repo: "/beta", ...params }), dir, async () => []);
    const tokens = await read({});
    const dollars = await read({ unit: "usd" });
    expect(tokens.unit).toBe("tokens");
    expect(dollars.unit).toBe("usd");
    // The unit changes only the order, never the totals.
    expect(dollars.totals).toEqual(tokens.totals);
    expect(dollars.sessions).toEqual(tokens.sessions);
    const { dated } = dollars.totals;
    expect(dated.tokens.input).toBe(9_000_050);
    expect(dated.cost.input).toBeCloseTo(0.63 + 0.68, 10);
    expect(dated.cost.output).toBeCloseTo(0.25, 10);
    expect(dated.cost.cacheRead).toBeCloseTo(0.18 + 0.28, 10);
    expect(dated.cost.cacheWrite).toBeCloseTo(0.25, 10);
    expect(dated.unpriced).toBe(1);
    expect(dollars.pricing).toEqual({ asOf: PRICING_AS_OF, unpriced: [{ model: "observed-model", events: 1 }] });
    expect(dollars.totals.undated.cost).toEqual(unpricedCost);

    expect(tokens.breakdown.map(row => row.value)).toEqual(["qwen/qwen4-35b-a3b", "gpt-6.2-sol", "claude-opus-5-5", "observed-model"]);
    expect(dollars.breakdown.map(row => row.value)).toEqual(["claude-opus-5-5", "gpt-6.2-sol", "observed-model", "qwen/qwen4-35b-a3b"]);
    const opus = dollars.breakdown[0]!.dated;
    expect(opus.cost.input).toBeCloseTo(0.63, 10);
    expect(opus.cost.output).toBeCloseTo(0.20, 10);
    expect(dollars.breakdown.at(-1)!.dated.cost).toEqual({ input: 0, output: 0, cacheRead: null, cacheWrite: null });
    expect(dollars.breakdown[2]!.dated).toMatchObject({ unpriced: 1, cost: unpricedCost });

    const split = (unit: string) => read({ unit, split: "model", interval: "total" });
    expect((await split("tokens")).split?.series.map(series => series.value)).toEqual(tokens.breakdown.map(row => row.value));
    const costSplit = await split("usd");
    expect(costSplit.split?.series.map(series => series.value)).toEqual(dollars.breakdown.map(row => row.value));
    const parts = sumBuckets(costSplit.periods[0]!.parts!.filter(part => part !== null));
    expect(parts.cost.input).toBeCloseTo(dated.cost.input!, 10);
    expect(parts.unpriced).toBe(dated.unpriced);
    expect(costSplit.periods[0]!.cost.output).toBeCloseTo(dated.cost.output!, 10);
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
    expect(html).toContain('<input type="radio" name="unit" value="usd">Dollars');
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
  expect(parse().interval).toBe("day");
  expect(parse({ interval: "month" }).interval).toBe("month");
  expect(() => parse({ interval: "year" })).toThrow("day, week, month, or total");
  expect(parse().split).toBeNull();
  expect(parse({ split: "agentType" }).split).toBe("agentType");
  expect(() => parse({ split: "session" })).toThrow("split dimension");
  expect(parse().unit).toBe("tokens");
  expect(parse({ unit: "usd" }).unit).toBe("usd");
  expect(() => parse({ unit: "dollars" })).toThrow("tokens or usd");

  expect(parseUsageWebArgs([])).toEqual({ port: 0, unit: "tokens" });
  expect(parseUsageWebArgs(["--port", "8080"])).toEqual({ port: 8080, unit: "tokens" });
  expect(parseUsageWebArgs(["--unit", "usd", "--port", "0"])).toEqual({ port: 0, unit: "usd" });
  expect(parseUsageWebArgs(["--port", "65535", "--unit", "dollars"])).toEqual({ port: 65535, unit: "usd" });
  for (const args of [["--unit", "euros"], ["--unit"], ["--port"], ["--port", "65536"], ["--port", "1", "--port", "2"],
    ["--unit", "usd", "--unit", "tokens"], ["extra"]]) {
    expect(() => parseUsageWebArgs(args)).toThrow("Usage: ib usage web [--port <0–65535>] [--unit tokens|usd]");
  }
  expect(help.stdout).toContain("--unit tokens|usd");
});
