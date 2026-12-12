import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { BACKOFF_BASE_MS, nameStatusPath, restoreBotName, restoreBotNameOnLaunch } from "./bot-name-status";

let home: string;

beforeEach(async () => { home = await mkdtemp(`${tmpdir()}/ib-bot-name-`); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

function fake(name: string) {
  let gets = 0;
  const sets: string[] = [];
  const client = {
    async getMyName() { gets++; return { ok: true, name } as const; },
    async setMyName(next: string) { sets.push(next); return { ok: true } as const; },
  };
  return { client, gets: () => gets, sets };
}

test.each(["🟢", "🟡", "🔴", "🟢 🟡"])("removes the %s suffix from Telegram's current display name", async dot => {
  await Bun.write(nameStatusPath(home), JSON.stringify({ applied: "running", baseName: "Old name" }));
  const bot = fake(`Allume CI ${dot}`);
  await restoreBotNameOnLaunch(bot.client, new AbortController().signal, home);
  expect(bot.gets()).toBe(1);
  expect(bot.sets).toEqual(["Allume CI"]);
  expect(await Bun.file(nameStatusPath(home)).json()).toEqual({ failures: 0 });
});

test("a plain display name gets no setMyName call", async () => {
  const bot = fake("Allume 🟢 CI");
  await restoreBotNameOnLaunch(bot.client, new AbortController().signal, home);
  expect(bot.gets()).toBe(1);
  expect(bot.sets).toEqual([]);
});

test("a failed lookup backs off before a later launch reads the name", async () => {
  const bot = fake("Allume CI 🟡");
  const client = { ...bot.client, async getMyName() { return { ok: false, retryAfterSec: null } as const; } };
  const now = () => 10_000;
  expect(await restoreBotName(client, { home, now })).toBe(BACKOFF_BASE_MS);
  expect(await restoreBotName(bot.client, { home, now: () => now() + 500 })).toBe(BACKOFF_BASE_MS - 500);
  expect(bot.gets()).toBe(0);
  expect(await restoreBotName(bot.client, { home, now: () => now() + BACKOFF_BASE_MS })).toBeNull();
  expect(bot.sets).toEqual(["Allume CI"]);
});

test("a failed rename persists Telegram's longer retry delay", async () => {
  const bot = fake("Allume CI 🟢");
  const retryAfterSec = 16 * 60 * 60;
  const client = { ...bot.client, async setMyName() { return { ok: false, retryAfterSec } as const; } };
  expect(await restoreBotName(client, { home, now: () => 10_000 })).toBe(retryAfterSec * 1_000);
  expect(await Bun.file(nameStatusPath(home)).json()).toEqual({ failures: 1, backoffUntil: 10_000 + retryAfterSec * 1_000 });
});

test("launch waits out an existing cooldown and then retries", async () => {
  await Bun.write(nameStatusPath(home), JSON.stringify({ failures: 1, backoffUntil: Date.now() + 100 }));
  const bot = fake("Allume CI 🔴");
  const restoration = restoreBotNameOnLaunch(bot.client, new AbortController().signal, home);
  expect(bot.gets()).toBe(0);
  await restoration;
  expect(bot.sets).toEqual(["Allume CI"]);
});

test("watcher shutdown cancels an existing cooldown wait", async () => {
  await Bun.write(nameStatusPath(home), JSON.stringify({ failures: 1, backoffUntil: Date.now() + 16 * 60 * 60_000 }));
  const bot = fake("Allume CI 🔴");
  const stop = new AbortController();
  const restoration = restoreBotNameOnLaunch(bot.client, stop.signal, home);
  stop.abort();
  await restoration;
  expect(bot.gets()).toBe(0);
});

test("shutdown preserves a server cooldown already received from the rename request", async () => {
  const stop = new AbortController();
  const bot = fake("Allume CI 🔴");
  const client = { ...bot.client, async setMyName() {
    stop.abort();
    return { ok: false, retryAfterSec: 1_800 } as const;
  } };
  const now = () => 10_000;
  await restoreBotName(client, { home, now, signal: stop.signal });
  expect(await restoreBotName(bot.client, { home, now })).toBe(1_800_000);
  expect(bot.gets()).toBe(1);
});
