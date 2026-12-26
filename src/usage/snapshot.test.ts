import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateUsageIndex, openUsageIndex } from "./index";
import { publishUsageSnapshot, usageIndexPath } from "./snapshot";

// Holds the lock that SQLite takes when the last connection to a WAL database
// closes, until shortly after the release file appears. It needs its own
// process: a reader that waits for a lock blocks its thread.
const HOLD_INDEX = `
  import { Database } from "bun:sqlite";
  import { existsSync } from "node:fs";
  const [path, release] = process.argv.slice(1);
  const db = new Database(path);
  db.exec("PRAGMA locking_mode = EXCLUSIVE");
  db.exec("BEGIN EXCLUSIVE; COMMIT");
  console.log("held");
  const deadline = performance.now() + 30_000;
  while (!existsSync(release) && performance.now() < deadline) await Bun.sleep(10);
  await Bun.sleep(200);
  db.close();
`;

test("publishing waits for a scan that is closing the index", async () => {
  const dir = await mkdtemp(join(tmpdir(), "usage-snapshot-"));
  try {
    const path = usageIndexPath(dir);
    const release = join(dir, "release");
    const scanTime = "2026-11-03T12:00:00.000Z";
    {
      using db = await openUsageIndex(path);
      migrateUsageIndex(db);
      db.query("INSERT INTO scan_runs VALUES (1, ?, '{}', '{}', '[]')").run(scanTime);
    }
    const holder = Bun.spawn([process.execPath, "-e", HOLD_INDEX, path, release], { stdout: "pipe", stderr: "inherit" });
    const query = Database.prototype.query;
    const firstRead = spyOn(Database.prototype, "query");
    try {
      const { value } = await holder.stdout.getReader().read();
      expect(new TextDecoder().decode(value)).toBe("held\n");
      expect(() => {
        using db = new Database(path, { readonly: true });
        db.prepare("SELECT COUNT(*) FROM scan_runs").get();
      }).toThrow("database is locked");

      // Release the lock only once the publisher reads the index, however late
      // that is. Its timeout is checked too, in case the lock is gone by the
      // time SQLite asks for it.
      let busyTimeout: unknown;
      firstRead.mockImplementationOnce(function (this: Database, sql: string) {
        busyTimeout = query.call(this, "PRAGMA busy_timeout").get();
        writeFileSync(release, "");
        return query.call(this, sql);
      } as typeof query);
      expect(await publishUsageSnapshot(dir)).toEqual({ scanCompletedAt: scanTime, fetchedAt: null });
      expect(busyTimeout).toEqual({ timeout: 30_000 });
      expect(await holder.exited).toBe(0);
    } finally {
      firstRead.mockRestore();
      holder.kill();
      await holder.exited;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
