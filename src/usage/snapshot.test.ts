import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateUsageIndex, openUsageIndex } from "./index";
import { publishUsageSnapshot, usageIndexPath } from "./snapshot";

// Holds the lock that SQLite takes when the last connection to a WAL database
// closes, until shortly after a line arrives on stdin. It needs its own process:
// a reader that waits for a lock blocks its thread.
const HOLD_INDEX = `
  import { Database } from "bun:sqlite";
  const db = new Database(process.argv[1]);
  db.exec("PRAGMA locking_mode = EXCLUSIVE");
  db.exec("BEGIN EXCLUSIVE; COMMIT");
  console.log("held");
  for await (const _ of console) break;
  await Bun.sleep(200);
  db.close();
  process.exit(0);
`;

test("publishing waits for a scan that is closing the index", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-snapshot-"));
  const path = usageIndexPath(dir);
  const scanTime = "2026-11-03T12:00:00.000Z";
  {
    using db = await openUsageIndex(path);
    migrateUsageIndex(db);
    db.query("INSERT INTO scan_runs VALUES (1, ?, '{}', '{}', '[]')").run(scanTime);
  }
  const holder = Bun.spawn([process.execPath, "-e", HOLD_INDEX, path], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  try {
    const { value } = await holder.stdout.getReader().read();
    expect(new TextDecoder().decode(value)).toBe("held\n");
    expect(() => {
      using db = new Database(path, { readonly: true });
      db.query("SELECT COUNT(*) FROM scan_runs").get();
    }).toThrow("database is locked");

    holder.stdin.write("release\n");
    await holder.stdin.flush();
    expect(await publishUsageSnapshot(dir)).toEqual({ scanCompletedAt: scanTime, fetchedAt: null });
    expect(await holder.exited).toBe(0);
  } finally {
    holder.kill();
    await holder.exited;
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
