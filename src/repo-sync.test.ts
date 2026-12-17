import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import { existsSync } from "fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { isPidAliveSinceCtx } from "./agents";
import { readRepoSync, repoSyncArrow, withRepoSync, type RepoSyncState } from "./repo-sync";
import * as runtimeNames from "./runtime-names";
import { waitFor } from "./test-utils";

// SPEC.md §3.7: a push or pull of a repo's main branch keeps a marker in
// <repo>/.itsybitsy/sync/ while it runs, so ib watch can show ↑ / ↓ / ↕.
describe("repo sync markers", () => {
  let repo: string;
  let syncDir: string;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), "ib-repo-sync-"));
    await mkdir(runtimeNames.runtimeDir(repo));
    syncDir = runtimeNames.repoSyncDir(repo);
  });

  afterEach(async () => {
    isPidAliveSinceCtx.reset();
    await rm(repo, { recursive: true, force: true });
  });

  test("a run shows its kind while it is pending, and its marker is gone once it settles", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<string>();
    // The marker is written before the run starts.
    const run = withRepoSync(repo, "push", () => {
      started.resolve();
      return release.promise;
    });
    await started.promise;

    const names = await readdir(syncDir);
    expect(names).toHaveLength(1);
    // <kind>-<pid>-<pidEpoch>-<seq>: this process wrote it.
    expect(names[0]).toMatch(new RegExp(`^push-${process.pid}-\\d+-\\d+$`));
    expect(await readRepoSync(repo)).toEqual({ push: true, pull: false });

    release.resolve("done");
    expect(await run).toBe("done");
    expect(await readdir(syncDir)).toEqual([]);
    expect(await readRepoSync(repo)).toBeNull();
  });

  test("a run that throws removes its marker and rethrows", async () => {
    await expect(withRepoSync(repo, "pull", async () => {
      expect(await readRepoSync(repo)).toEqual({ push: false, pull: true });
      throw new Error("fetch failed");
    })).rejects.toThrow("fetch failed");
    expect(await readdir(syncDir)).toEqual([]);
  });

  test("a push and a pull at once read as both, and two runs of one kind keep separate markers", async () => {
    const release = Promise.withResolvers<void>();
    const seen: (RepoSyncState | null)[] = [];
    let started = 0;
    const held = () => { started++; return release.promise; };
    const runs = [withRepoSync(repo, "push", held), withRepoSync(repo, "pull", held), withRepoSync(repo, "pull", held)];
    await waitFor(() => started === 3, { message: "three held runs to start" });
    await withRepoSync(repo, "pull", async () => {
      seen.push(await readRepoSync(repo));
      expect(await readdir(syncDir)).toHaveLength(4);
    });
    // The fourth run's marker is gone; the three held runs' markers remain.
    expect(await readdir(syncDir)).toHaveLength(3);
    release.resolve();
    await Promise.all(runs);
    expect(seen).toEqual([{ push: true, pull: true }]);
    expect(await readdir(syncDir)).toEqual([]);
  });

  test("a repo without .itsybitsy/ gets no marker and no runtime directory, and the run still runs", async () => {
    const bare = await mkdtemp(join(tmpdir(), "ib-repo-sync-bare-"));
    try {
      expect(await withRepoSync(bare, "push", async () => "pushed")).toBe("pushed");
      expect(existsSync(runtimeNames.runtimeDir(bare))).toBe(false);
      expect(await readRepoSync(bare)).toBeNull();
    } finally {
      await rm(bare, { recursive: true, force: true });
    }
  });

  test("a marker whose writer is gone is removed; a live writer's is kept; other files are left alone", async () => {
    await mkdir(syncDir);
    const deadPid = 999_999;
    await writeFile(join(syncDir, `push-${deadPid}-1700000000-1`), "");
    await writeFile(join(syncDir, `pull-${process.pid}-0-7`), "");
    await writeFile(join(syncDir, "notes.txt"), "");
    const asked: [number, number | undefined][] = [];
    isPidAliveSinceCtx.set((pid, epoch) => {
      asked.push([pid, epoch]);
      return pid === process.pid;
    });

    expect(await readRepoSync(repo)).toEqual({ push: false, pull: true });
    expect((await readdir(syncDir)).sort()).toEqual(["notes.txt", `pull-${process.pid}-0-7`]);
    // The marker's epoch is passed on; 0 (no epoch) is passed as undefined.
    expect(asked).toContainEqual([deadPid, 1700000000]);
    expect(asked).toContainEqual([process.pid, undefined]);
  });

  test("a repo whose only markers are stale reads as idle", async () => {
    await mkdir(syncDir);
    await writeFile(join(syncDir, "pull-999999-0-1"), "");
    isPidAliveSinceCtx.set(() => false);
    expect(await readRepoSync(repo)).toBeNull();
    expect(await readdir(syncDir)).toEqual([]);
  });

  test("repoSyncArrow: ↑ push, ↓ pull, ↕ both", () => {
    expect(repoSyncArrow({ push: true, pull: false })).toBe("↑");
    expect(repoSyncArrow({ push: false, pull: true })).toBe("↓");
    expect(repoSyncArrow({ push: true, pull: true })).toBe("↕");
  });
});
