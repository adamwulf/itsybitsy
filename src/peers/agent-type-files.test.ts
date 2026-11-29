import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, link, mkdtemp, mkdir, readdir, readlink, rename, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetUserHome, setUserHome } from "../home";
import { AGENT_TYPE_FILE_LIMITS, readAgentTypeFiles, replaceAgentTypeFiles } from "./agent-type-files";

let home: string;
let root: string;
let dir: string;
let backups: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ib-agent-type-files-"));
  root = join(home, ".itsybitsy");
  dir = join(root, "agent-types");
  backups = join(root, "agent-types-backups");
  setUserHome(home);
});

afterEach(async () => {
  resetUserHome();
  await rm(home, { recursive: true, force: true });
});

async function unzip(archive: string, option: "-Z1" | "-p", ...names: string[]) {
  const command = Bun.spawn({
    cmd: ["/usr/bin/unzip", option, archive, ...names],
    stdout: "pipe",
    stderr: "ignore",
  });
  const output = Buffer.from(await new Response(command.stdout).arrayBuffer());
  expect(await command.exited).toBe(0);
  return output;
}

describe("readAgentTypeFiles", () => {
  test("reads only regular top-level markdown, including layers, in filename order", async () => {
    await mkdir(join(dir, "nested.md"), { recursive: true });
    await Bun.write(join(dir, "nested.md", "private.md"), "nested");
    await Bun.write(join(dir, "worker.md"), "\uFEFF# Worker\r\n\n");
    await Bun.write(join(dir, "_all.md"), "instructions\n");
    await Bun.write(join(dir, "_non_coordinator.md"), "");
    await Bun.write(join(dir, "README.txt"), "notes");
    await Bun.write(join(dir, "upper.MD"), "unrelated");
    await Bun.write(join(home, "outside.md"), "outside");
    await symlink(join(home, "outside.md"), join(dir, "alias.txt"));
    expect(await readAgentTypeFiles()).toEqual([
      { name: "_all.md", content: "instructions\n" },
      { name: "_non_coordinator.md", content: "" },
      { name: "worker.md", content: "\uFEFF# Worker\r\n\n" },
    ]);
  });

  test("rejects a missing directory and accepts a deliberately empty directory", async () => {
    await expect(readAgentTypeFiles()).rejects.toThrow("Agent type directory is missing");
    expect(await readdir(home)).toEqual([]);
    await mkdir(root);
    await expect(readAgentTypeFiles()).rejects.toThrow("Agent type directory is missing");
    await mkdir(dir);
    expect(await readAgentTypeFiles()).toEqual([]);
    expect(await readdir(root)).toEqual(["agent-types"]);
  });

  test("rejects a top-level Markdown symlink without reading its target", async () => {
    await mkdir(dir, { recursive: true });
    await Bun.write(join(dir, "worker.md"), "regular type");
    await Bun.write(join(home, "outside.md"), "symlinked type");
    await symlink(join(home, "outside.md"), join(dir, "_all.md"));
    await expect(readAgentTypeFiles()).rejects.toThrow('Cannot publish symlinked agent type "_all.md"');
  });

  test("rejects oversized or invalid UTF-8 files", async () => {
    await mkdir(dir, { recursive: true });
    const file = join(dir, "worker.md");
    await Bun.write(file, "x".repeat(AGENT_TYPE_FILE_LIMITS.maxFileBytes + 1));
    await expect(readAgentTypeFiles()).rejects.toThrow("per-file byte limit");
    await Bun.write(file, Uint8Array.of(255));
    await expect(readAgentTypeFiles()).rejects.toThrow();
  });

  test("rejects a symlink at the agent-types directory", async () => {
    await mkdir(root);
    await mkdir(join(home, "outside"));
    await symlink(join(home, "outside"), dir);
    await expect(readAgentTypeFiles()).rejects.toThrow();
    await expect(replaceAgentTypeFiles([{ name: "worker.md", content: "unwanted" }])).rejects.toThrow();
    expect(await readdir(join(home, "outside"))).toEqual([]);
    expect(await readdir(root)).toEqual(["agent-types"]);
  });
});

describe("replaceAgentTypeFiles", () => {
  test("replaces the markdown set and keeps the receiver's exact old bytes in a ZIP", async () => {
    await mkdir(join(dir, "folder.md"), { recursive: true });
    await Bun.write(join(dir, "folder.md", "nested.md"), "nested");
    await Bun.write(join(dir, "keep.txt"), "local");
    await Bun.write(join(dir, "_all.md"), "old layer\r\n");
    const oldBytes = Buffer.from([0xef, 0xbb, 0xbf, 0xff, 0x0a]);
    await Bun.write(join(dir, "obsolete.md"), oldBytes);
    await symlink("keep.txt", join(dir, "symlink.txt"));
    await chmod(dir, 0o750);
    await chmod(join(dir, "folder.md"), 0o511);
    await chmod(join(dir, "folder.md", "nested.md"), 0o640);
    await chmod(join(dir, "_all.md"), 0o640);
    const keepInode = (await stat(join(dir, "keep.txt"))).ino;

    const incoming = [
      { name: "_all.md", content: "new layer\n" },
      { name: "helper.md", content: "" },
    ];
    const backup = await replaceAgentTypeFiles(incoming);

    expect(await Bun.file(join(dir, "_all.md")).text()).toBe("new layer\n");
    expect(await Bun.file(join(dir, "helper.md")).text()).toBe("");
    expect((await readdir(dir)).sort()).toEqual(["_all.md", "folder.md", "helper.md", "keep.txt", "symlink.txt"]);
    expect(await Bun.file(join(dir, "folder.md", "nested.md")).text()).toBe("nested");
    expect(await Bun.file(join(dir, "keep.txt")).text()).toBe("local");
    expect(await readlink(join(dir, "symlink.txt"))).toBe("keep.txt");
    expect((await stat(dir)).mode & 0o777).toBe(0o750);
    const folderMode = (await stat(join(dir, "folder.md"))).mode & 0o777;
    await chmod(join(dir, "folder.md"), 0o711); // Let fixture teardown remove the nested file.
    expect(folderMode).toBe(0o511);
    expect((await stat(join(dir, "folder.md", "nested.md"))).mode & 0o777).toBe(0o640);
    expect((await stat(join(dir, "_all.md"))).mode & 0o777).toBe(0o640);
    expect((await stat(join(dir, "keep.txt"))).ino).toBe(keepInode);
    expect((await unzip(backup, "-Z1")).toString().trim().split("\n").sort()).toEqual(["_all.md", "obsolete.md"]);
    expect((await unzip(backup, "-p", "_all.md")).toString()).toBe("old layer\r\n");
    expect(await unzip(backup, "-p", "obsolete.md")).toEqual(oldBytes);
    expect((await stat(backup)).mode & 0o777).toBe(0o600);
    expect((await readdir(root)).sort()).toEqual(["agent-types", "agent-types-backups"]);
  });

  test("writes a valid empty backup on first receive and a distinct backup on an empty replacement", async () => {
    const first = await replaceAgentTypeFiles([{ name: "worker.md", content: "local" }]);
    const second = await replaceAgentTypeFiles([]);
    expect(first).not.toBe(second);
    const empty = Buffer.alloc(22);
    empty.writeUInt32LE(0x06054b50);
    expect(Buffer.from(await Bun.file(first).arrayBuffer())).toEqual(empty);
    expect((await unzip(second, "-p", "worker.md")).toString()).toBe("local");
    expect(await readAgentTypeFiles()).toEqual([]);
    expect(await readdir(dir)).toEqual([]);
  });

  test("supports a change to filename casing", async () => {
    await mkdir(dir, { recursive: true });
    await Bun.write(join(dir, "Worker.md"), "old");
    const backup = await replaceAgentTypeFiles([{ name: "worker.md", content: "new" }]);
    expect(await readdir(dir)).toEqual(["worker.md"]);
    expect((await unzip(backup, "-p", "Worker.md")).toString()).toBe("old");
  });

  test("backs up both names of an existing hard-linked agent type", async () => {
    await mkdir(dir, { recursive: true });
    await Bun.write(join(dir, "first.md"), "old");
    await link(join(dir, "first.md"), join(dir, "second.md"));
    const backup = await replaceAgentTypeFiles([]);
    expect((await unzip(backup, "-Z1")).toString().trim().split("\n").sort()).toEqual(["first.md", "second.md"]);
    expect(await readAgentTypeFiles()).toEqual([]);
  });

  test("rejects invalid names, duplicates, and UTF-8 limits before touching disk", async () => {
    for (const name of [
      "../outside.md", "/absolute.md", "sub/nested.md", "sub\\nested.md", "C:worker.md", ".md",
      "worker.MD", "worker.md\0", "worker\n.md", "worker\u202E.md", "é".repeat(127) + ".md",
    ]) {
      await expect(replaceAgentTypeFiles([{ name, content: "" }])).rejects.toThrow("Invalid agent type filename");
    }
    for (const [first, second] of [["same.md", "same.md"], ["Worker.md", "worker.md"], ["é.md", "e\u0301.md"]]) {
      await expect(replaceAgentTypeFiles([
        { name: first!, content: "" }, { name: second!, content: "" },
      ])).rejects.toThrow("Duplicate agent type filename");
    }
    await expect(replaceAgentTypeFiles([{ name: "type.md", content: "\ud800" }])).rejects.toThrow("UTF-8");
    const { maxFileBytes, maxTotalBytes, maxFiles } = AGENT_TYPE_FILE_LIMITS;
    const largest = "é".repeat(maxFileBytes / 2);
    await expect(replaceAgentTypeFiles([{ name: "large.md", content: largest + "x" }])).rejects.toThrow("per-file byte limit");
    const atTotalLimit = Array.from({ length: maxTotalBytes / maxFileBytes }, (_, i) => ({
      name: `type-${i}.md`, content: largest,
    }));
    await expect(replaceAgentTypeFiles([...atTotalLimit, { name: "extra.md", content: "x" }])).rejects.toThrow("total byte limit");
    await expect(replaceAgentTypeFiles(Array.from({ length: maxFiles + 1 }, (_, i) => ({
      name: `type-${i}.md`, content: "",
    })))).rejects.toThrow("Too many agent type files");
    expect(await readdir(home)).toEqual([]);
    await replaceAgentTypeFiles(atTotalLimit);
    expect(await readAgentTypeFiles()).toEqual(atTotalLimit);
  });

  test("leaves the live files untouched when the backup cannot be saved", async () => {
    await mkdir(dir, { recursive: true });
    await Bun.write(join(dir, "old.md"), "before");
    await Bun.write(backups, "blocked");
    await expect(replaceAgentTypeFiles([{ name: "new.md", content: "after" }])).rejects.toThrow();
    expect(await readdir(dir)).toEqual(["old.md"]);
    expect(await readAgentTypeFiles()).toEqual([{ name: "old.md", content: "before" }]);
    await rename(backups, join(root, "saved-local-file"));
    await replaceAgentTypeFiles([{ name: "new.md", content: "retry" }]);
    expect(await readAgentTypeFiles()).toEqual([{ name: "new.md", content: "retry" }]);
  });

  test("leaves the live directory untouched after a staged destination conflict", async () => {
    await mkdir(join(dir, "blocked.md"), { recursive: true });
    await Bun.write(join(dir, "other.txt"), "local");
    await Bun.write(join(dir, "old.md"), "old");
    await Bun.write(join(dir, "worker.md"), "original");
    const inode = (await stat(join(dir, "worker.md"))).ino;

    await expect(replaceAgentTypeFiles([
      { name: "worker.md", content: "updated" },
      { name: "new.md", content: "added" },
      { name: "blocked.md", content: "conflict" },
    ])).rejects.toThrow("conflicts with an existing entry");

    expect((await readdir(dir)).sort()).toEqual(["blocked.md", "old.md", "other.txt", "worker.md"]);
    expect((await stat(join(dir, "blocked.md"))).isDirectory()).toBe(true);
    expect((await stat(join(dir, "worker.md"))).ino).toBe(inode);
    expect(await readAgentTypeFiles()).toEqual([
      { name: "old.md", content: "old" }, { name: "worker.md", content: "original" },
    ]);
    expect(await readdir(root)).toEqual(["agent-types"]);
  });

  test("rejects a receiver Markdown symlink before writing a backup", async () => {
    await mkdir(dir, { recursive: true });
    await Bun.write(join(home, "outside.md"), "dotfile");
    await symlink(join(home, "outside.md"), join(dir, "_all.md"));
    await expect(replaceAgentTypeFiles([{ name: "_all.md", content: "incoming" }]))
      .rejects.toThrow('Cannot replace symlinked agent type "_all.md"');
    expect(await Bun.file(join(home, "outside.md")).text()).toBe("dotfile");
    expect(await readlink(join(dir, "_all.md"))).toBe(join(home, "outside.md"));
    expect(await readdir(root)).toEqual(["agent-types"]);
  });

  test("refuses a backup that exceeds the per-file, total, or count limit", async () => {
    await mkdir(dir, { recursive: true });
    const large = join(dir, "large.md");
    const maxFileBytes = 2 * 1024 * 1024;
    await Bun.write(large, "");
    await truncate(large, maxFileBytes + 1);
    await expect(replaceAgentTypeFiles([])).rejects.toThrow("backup per-file byte limit");
    expect((await stat(large)).size).toBe(maxFileBytes + 1);
    await truncate(large, maxFileBytes);
    for (let i = 0; i < 8; i++) {
      const path = join(dir, `large-${i}.md`);
      await Bun.write(path, "");
      await truncate(path, maxFileBytes);
    }
    await expect(replaceAgentTypeFiles([])).rejects.toThrow("backup total byte limit");
    expect(await readdir(dir)).toHaveLength(9);
    for (let i = 0; i < 504; i++) await Bun.write(join(dir, `empty-${i}.md`), "");
    await expect(replaceAgentTypeFiles([])).rejects.toThrow("Too many agent type files to back up");
    expect(await readdir(dir)).toHaveLength(513);
    expect(await readdir(root)).toEqual(["agent-types"]);
  });

  test("checks authorization after the backup while the original directory is still live", async () => {
    await mkdir(dir, { recursive: true });
    await Bun.write(join(dir, "old.md"), "old");
    const originalInode = (await stat(dir)).ino;
    const incoming = [{ name: "new.md", content: "new" }];
    await expect(replaceAgentTypeFiles(incoming, async () => {
      const [archive] = await readdir(backups);
      expect((await unzip(join(backups, archive!), "-p", "old.md")).toString()).toBe("old");
      expect(await readdir(dir)).toEqual(["old.md"]);
      expect((await stat(dir)).ino).toBe(originalInode);
      throw new Error("Pairing ended");
    })).rejects.toThrow("Pairing ended");
    expect(await readdir(dir)).toEqual(["old.md"]);
    expect((await stat(dir)).ino).toBe(originalInode);
    expect(await readdir(backups)).toEqual([]);

    await replaceAgentTypeFiles(incoming, async () => {
      expect((await stat(dir)).ino).toBe(originalInode);
      expect(await readdir(backups)).toHaveLength(1);
    });
    expect((await stat(dir)).ino).not.toBe(originalInode);
    expect(await readAgentTypeFiles()).toEqual(incoming);
  });

  test("keeps an in-place edit that happens after the backup and removes the unused ZIP", async () => {
    await mkdir(dir, { recursive: true });
    const type = join(dir, "worker.md");
    await Bun.write(type, "old");
    const originalDirectory = await stat(dir);
    const originalType = await stat(type);

    await expect(replaceAgentTypeFiles([{ name: "worker.md", content: "published" }], async () => {
      expect(await readdir(backups)).toHaveLength(1);
      await writeFile(type, "new");
      expect((await stat(dir)).ctimeMs).toBe(originalDirectory.ctimeMs);
      expect((await stat(type)).ino).toBe(originalType.ino);
    })).rejects.toThrow('Agent type "worker.md" changed while staging the replacement');

    expect(await readAgentTypeFiles()).toEqual([{ name: "worker.md", content: "new" }]);
    expect(await readdir(backups)).toEqual([]);
    expect((await readdir(root)).sort()).toEqual(["agent-types", "agent-types-backups"]);
  });

  test("serializes concurrent replacements and snapshots into complete sets", async () => {
    await mkdir(dir, { recursive: true });
    const original = [{ name: "original.md", content: "before" }];
    await Bun.write(join(dir, "original.md"), "before");
    const a = [{ name: "first.md", content: "first" }, { name: "worker.md", content: "a" }];
    const b = [{ name: "second.md", content: "second" }, { name: "worker.md", content: "b" }];

    const [first, observed, second] = await Promise.all([
      replaceAgentTypeFiles(a), readAgentTypeFiles(), replaceAgentTypeFiles(b),
    ]);
    const final = await readAgentTypeFiles();
    expect([a, b]).toContainEqual(final);
    expect([original, a, b]).toContainEqual(observed);
    const aWasLast = final[0]?.name === "first.md";
    expect((await unzip(aWasLast ? second : first, "-Z1")).toString().trim()).toBe("original.md");
    const intermediate = await unzip(aWasLast ? first : second, "-p", "worker.md");
    expect(intermediate.toString()).toBe(aWasLast ? "b" : "a");
    expect(await readdir(backups)).toHaveLength(2);
  });
});
