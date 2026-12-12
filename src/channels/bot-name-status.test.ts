import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { applyBotNameStatus, backoffMs, nameStatusPath, stripStatusDot, BACKOFF_BASE_MS, BACKOFF_MAX_MS, type BotStatus, type NameClient } from "./bot-name-status";

function fake(opts: { name?: string; failSet?: { retryAfterSec: number | null } } = {}) {
  const sets: string[] = [];
  let gets = 0;
  const client: NameClient = {
    async getMyName() { gets++; return { ok: true, name: opts.name ?? "Winston" }; },
    async setMyName(name) {
      sets.push(name);
      return opts.failSet ? { ok: false, retryAfterSec: opts.failSet.retryAfterSec } : { ok: true };
    },
  };
  return { client, sets, gets: () => gets };
}
const home = () => mkdtempSync(join(tmpdir(), "ib-name-"));

describe("bot name status", () => {
  test("sets the dot, and never renames when the name already shows the state", async () => {
    const h = home(); const f = fake();
    expect(await applyBotNameStatus("waiting", f.client, { home: h })).toBe(true);
    expect(await applyBotNameStatus("waiting", f.client, { home: h })).toBe(false);
    expect(await applyBotNameStatus("running", f.client, { home: h })).toBe(true);
    expect(f.sets).toEqual(["Winston 🟡", "Winston 🟢"]);
    expect(f.gets()).toBe(1);
  });
  test("a stopped state shows red", async () => {
    const f = fake();
    await applyBotNameStatus("stopped", f.client, { home: home() });
    expect(f.sets).toEqual(["Winston 🔴"]);
  });
  test("uses the latest turn when a prompt arrives during the first name lookup", async () => {
    const f = fake();
    let status: BotStatus = "waiting";
    const rename = applyBotNameStatus(() => status, f.client, { home: home() });
    await Promise.resolve();
    expect(f.gets()).toBe(1);
    status = "running";
    expect(await rename).toBe(true);
    expect(f.sets).toEqual(["Winston 🟢"]);
  });
  test("caches a matching remote dot without renaming on a cold cache", async () => {
    const h = home();
    const f = fake({ name: "Winston 🟡" });
    expect(await applyBotNameStatus("waiting", f.client, { home: h })).toBe(false);
    expect(await applyBotNameStatus("waiting", f.client, { home: h })).toBe(false);
    expect(f.gets()).toBe(1);
    expect(f.sets).toEqual([]);
  });
  test("strips an existing dot from the base name", async () => {
    expect(stripStatusDot("Winston 🟢")).toBe("Winston");
    const f = fake({ name: "Winston 🟡" });
    await applyBotNameStatus("running", f.client, { home: home() });
    expect(f.sets).toEqual(["Winston 🟢"]);
  });
  test("any error backs off, growing, and sends nothing while backed off", async () => {
    const h = home(); const f = fake({ failSet: { retryAfterSec: null } });
    expect(await applyBotNameStatus("waiting", f.client, { home: h, now: 1000 })).toBe(false);
    expect(await applyBotNameStatus("running", f.client, { home: h, now: 1000 + BACKOFF_BASE_MS - 1 })).toBe(false);
    expect(f.sets.length).toBe(1);
    expect(await applyBotNameStatus("running", f.client, { home: h, now: 1000 + BACKOFF_BASE_MS })).toBe(false);
    expect(f.sets.length).toBe(2);
    expect(JSON.parse(readFileSync(nameStatusPath(h), "utf-8")).backoffUntil).toBe(1000 + BACKOFF_BASE_MS + 2 * BACKOFF_BASE_MS);
  });
  test("a flood wait longer than the backoff wins, and the backoff is capped", () => {
    expect(backoffMs(1, 600)).toBe(600_000);
    expect(backoffMs(30, null)).toBe(BACKOFF_MAX_MS);
  });
});
