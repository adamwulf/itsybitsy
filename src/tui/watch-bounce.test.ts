import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultOutboxDir } from "../channels/outbox";
import { resetUserHome, setUserHome } from "../home";
import { notifyBounceCompleted, notifyBounceStarted, recordBounceShutdown } from "./watch-bounce";

test("queues one completion notice when the replacement watcher comes up under the same bounce.sh", async () => {
  const home = await mkdtemp(join(tmpdir(), "watch-bounce-"));
  setUserHome(home);
  try {
    const outbox = defaultOutboxDir();
    const queuedMessages = async () => Promise.all(
      (await readdir(outbox)).map(name => Bun.file(join(outbox, name)).text()),
    );

    await notifyBounceStarted();
    expect(await queuedMessages()).toEqual(["ib watch bounce started."]);
    await recordBounceShutdown(123);
    await notifyBounceCompleted(456);
    expect(await queuedMessages()).toEqual(["ib watch bounce started."]);

    await notifyBounceCompleted(123);
    await notifyBounceCompleted(123);
    expect((await queuedMessages()).sort()).toEqual([
      "ib watch bounce completed.",
      "ib watch bounce started.",
    ]);
  } finally {
    resetUserHome();
    await rm(home, { recursive: true, force: true });
  }
});
