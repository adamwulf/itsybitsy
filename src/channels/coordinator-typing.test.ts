import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetUserHome, setUserHome } from "../home";
import { clearSystemTurnState, writeSystemTurnState } from "../system-coordinator-state";
import { waitFor } from "../test-utils";
import { addChat, removeChat } from "./access";
import { startCoordinatorTyping, TYPING_REFRESH_MS } from "./coordinator-typing";
import { fetchCtx, TelegramClient, type SendChatActionOptions } from "./telegram-client";

const CHAT = "12345";
let account: string;
let home: string;
let shutdown: AbortController;

beforeEach(async () => {
  account = await mkdtemp(join(tmpdir(), "ib-coordinator-typing-"));
  home = join(account, ".itsybitsy");
  await mkdir(home);
  setUserHome(account);
  shutdown = new AbortController();
  await addChat(CHAT);
});

afterEach(async () => {
  shutdown.abort();
  fetchCtx.reset();
  resetUserHome();
  await rm(account, { recursive: true, force: true });
});

test("a submitted turn sends typing at once, refreshes on the interval, then stops", async () => {
  // The production interval, under Telegram's five-second display window.
  expect(TYPING_REFRESH_MS).toBe(4_000);
  const refreshMs = 300;
  const actions: { opts: SendChatActionOptions; at: number; signal?: AbortSignal }[] = [];
  const client = {
    async sendChatAction(opts: SendChatActionOptions, signal?: AbortSignal) {
      actions.push({ opts, signal, at: performance.now() });
    },
  };
  writeSystemTurnState("waiting", home);
  startCoordinatorTyping(client, CHAT, shutdown.signal, undefined, refreshMs, 20);
  expect(actions).toHaveLength(0);

  const runningAt = performance.now();
  writeSystemTurnState("running", home);
  await waitFor(() => actions.length === 1, { message: "initial typing action" });
  await waitFor(() => actions.length === 2, { message: "typing refresh" });
  expect(actions.map(({ opts }) => opts)).toEqual([
    { chat_id: CHAT, action: "typing" }, { chat_id: CHAT, action: "typing" },
  ]);
  // The interval runs between starts, and the first start follows this write.
  // The first action itself can be late: its access check reads a file.
  expect(actions[1]!.at - runningAt).toBeGreaterThan(refreshMs - 20);

  writeSystemTurnState("waiting", home);
  await waitFor(() => actions[1]!.signal?.aborted === true, { message: "finished turn cancelled" });
  await Bun.sleep(refreshMs + 100);
  expect(actions).toHaveLength(2);
});

test("clearing a turn aborts the active request, and revoked chat access blocks the next turn", async () => {
  const actions: AbortSignal[] = [];
  const client = {
    async sendChatAction(_opts: SendChatActionOptions, signal: AbortSignal) {
      actions.push(signal);
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    },
  };
  writeSystemTurnState("running", home);
  startCoordinatorTyping(client, CHAT, shutdown.signal, undefined, undefined, 20);
  await waitFor(() => actions.length === 1, { message: "running turn discovered at startup" });

  clearSystemTurnState(home);
  await waitFor(() => actions[0]!.aborted, { message: "request cancelled after clearing the turn" });

  await removeChat(CHAT);
  writeSystemTurnState("running", home);
  await Bun.sleep(100);
  expect(actions).toHaveLength(1);
});

test("a Telegram flood-control deadline still applies to the next turn", async () => {
  const signals: AbortSignal[] = [];
  fetchCtx.set(async (_url, init) => {
    signals.push(init!.signal!);
    return Response.json({ ok: false, parameters: { retry_after: 30 } }, { status: 429 });
  });
  writeSystemTurnState("running", home);
  startCoordinatorTyping(new TelegramClient({ token: "test-token" }), CHAT, shutdown.signal, undefined, undefined, 20);
  await waitFor(() => signals.length === 1, { message: "first typing request" });

  writeSystemTurnState("waiting", home);
  await waitFor(() => signals[0]!.aborted, { message: "first turn ended" });
  writeSystemTurnState("running", home);
  await Bun.sleep(100);
  expect(signals).toHaveLength(1);
});
