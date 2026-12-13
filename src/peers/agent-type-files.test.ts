import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, link, mkdtemp, mkdir, readFile, readdir, readlink, rename, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetUserHome, setUserHome } from "../home";
import {
  AGENT_TYPE_FILE_LIMITS, SSH_DIRECTORY_SNAPSHOT_LIMITS, SSH_DIRECTORY_SNAPSHOT_MAX_BYTES,
  readAgentTypeFiles, readAgentTypePublishSnapshot, replaceAgentTypeFiles, replaceAgentTypePublishSnapshot,
  validateAgentTypePublishSnapshot, type AgentTypePublishSnapshot,
} from "./agent-type-files";

let home: string;
let root: string;
let dir: string;
let backups: string;
let ssh: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "ib-agent-type-files-"));
  root = join(home, ".itsybitsy");
  dir = join(root, "agent-types");
  backups = join(root, "agent-types-backups");
  ssh = join(root, "ssh");
  setUserHome(home);
});

afterEach(async () => {
  resetUserHome();
  await restoreFixtureAccess(home);
  await rm(home, { recursive: true, force: true });
});

async function restoreFixtureAccess(path: string) {
  // Failed assertions can leave read-only live and staged directories behind.
  await chmod(path, 0o700);
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.isDirectory()) await restoreFixtureAccess(join(path, entry.name));
  }
}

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

function sshFile(path: string, content = "", mode = 0o600) {
  return { kind: "file" as const, path, content: Buffer.from(content).toString("base64"), mode };
}

function sshFolder(path: string, mode = 0o700) {
  return { kind: "directory" as const, path, mode };
}

async function initPublishFixture() {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "old.md"), "old");
}

describe("agent type publish snapshot", () => {
  test("captures binary SSH files and nested directories, then mirrors permissions and keeps the displaced ZIP restorable", async () => {
    await initPublishFixture();
    const bytes = Buffer.from([0, 0xff, 0xfe, 0x0d, 0x0a]);
    const script = "nested/git-ssh";
    await mkdir(join(ssh, "nested", "empty"), { recursive: true });
    await writeFile(join(ssh, script), bytes);
    await chmod(join(ssh, script), 0o751);
    await chmod(join(ssh, "nested"), 0o750);
    await chmod(join(ssh, "nested", "empty"), 0o700);
    await chmod(ssh, 0o711);
    const original = await readAgentTypePublishSnapshot();
    expect(original).toEqual({
      files: [{ name: "old.md", content: "old" }],
      ssh: {
        mode: 0o711,
        entries: [
          sshFolder("nested", 0o750),
          sshFolder("nested/empty"),
          { kind: "file", path: script, content: bytes.toString("base64"), mode: 0o751 },
        ],
      },
    });

    const incoming: AgentTypePublishSnapshot = {
      files: [{ name: "new.md", content: "new" }],
      ssh: {
        mode: 0o750,
        entries: [sshFile("next/git-ssh", "#!/bin/sh\n", 0o711), sshFolder("next", 0o510)],
      },
    };
    const backup = await replaceAgentTypePublishSnapshot(incoming);
    expect(await readAgentTypePublishSnapshot()).toEqual({
      ...incoming, ssh: { mode: incoming.ssh!.mode, entries: [...incoming.ssh!.entries].reverse() },
    });
    expect(await readdir(ssh)).toEqual(["next"]);
    expect(await readFile(join(ssh, "next", "git-ssh"), "utf-8")).toBe("#!/bin/sh\n");
    expect((await unzip(backup, "-Z1")).toString().trim().split("\n").sort()).toEqual([
      "old.md", "ssh/", "ssh/nested/", "ssh/nested/empty/", "ssh/nested/git-ssh",
    ]);
    expect(await unzip(backup, "-p", "ssh/nested/git-ssh")).toEqual(bytes);
    const extracted = join(home, "extracted");
    expect(await Bun.spawn({ cmd: ["/usr/bin/unzip", "-q", backup, "-d", extracted] }).exited).toBe(0);
    expect((await stat(join(extracted, "ssh", script))).mode & 0o777).toBe(0o751);
    expect((await stat(join(extracted, "ssh", "nested"))).mode & 0o777).toBe(0o750);
    expect(await readdir(join(extracted, "ssh", "nested", "empty"))).toEqual([]);
    expect((await stat(backup)).mode & 0o777).toBe(0o600);
  });

  test("distinguishes missing SSH from an empty tree and archives both emptied and deleted configs", async () => {
    await initPublishFixture();
    const absent = await readAgentTypePublishSnapshot();
    expect(absent.ssh).toBeNull();
    const empty = { ...absent, ssh: { mode: 0o700, entries: [] } };
    const first = await replaceAgentTypePublishSnapshot(empty);
    expect(await readAgentTypePublishSnapshot()).toEqual(empty);
    expect((await unzip(first, "-Z1")).toString().trim()).toBe("old.md");
    const removedEmpty = await replaceAgentTypePublishSnapshot(absent);
    expect(await readAgentTypePublishSnapshot()).toEqual(absent);
    expect((await unzip(removedEmpty, "-Z1")).toString().trim().split("\n")).toContain("ssh/");
    await replaceAgentTypePublishSnapshot({ ...absent, ssh: { mode: 0o700, entries: [sshFile("config", "local")] } });
    const removedConfig = await replaceAgentTypePublishSnapshot(absent);
    expect((await unzip(removedConfig, "-p", "ssh/config")).toString()).toBe("local");
    expect(await readAgentTypePublishSnapshot()).toEqual(absent);
    expect(await readdir(backups)).toHaveLength(4);
  });

  test("reads and replaces through a trusted symlinked state root", async () => {
    const dotfiles = join(home, "dotfiles");
    await mkdir(dotfiles);
    await symlink(dotfiles, root);
    await initPublishFixture();
    await mkdir(ssh);
    await writeFile(join(ssh, "config"), "old config");
    expect((await readAgentTypePublishSnapshot()).ssh?.entries).toEqual([
      { ...sshFile("config", "old config"), mode: (await stat(join(ssh, "config"))).mode & 0o777 },
    ]);

    const incoming = { files: [], ssh: { mode: 0o700, entries: [sshFile("config", "replaced")] } };
    const archive = await replaceAgentTypePublishSnapshot(incoming);
    expect((await unzip(archive, "-p", "ssh/config")).toString()).toBe("old config");
    expect(await readAgentTypePublishSnapshot()).toEqual(incoming);
    expect(await readlink(root)).toBe(dotfiles);
    expect((await readdir(dotfiles)).sort()).toEqual(["agent-types", "agent-types-backups", "ssh"]);
  });

  test("installs, replaces and deletes a read-only SSH root without changing the mode in the backup", async () => {
    await initPublishFixture();
    const publish = (content: string) => replaceAgentTypePublishSnapshot({
      files: [], ssh: { mode: 0o500, entries: [sshFile("config", content)] },
    });
    await publish("first");
    expect((await stat(ssh)).mode & 0o777).toBe(0o500);
    const displaced = await publish("replacement");
    expect((await stat(ssh)).mode & 0o777).toBe(0o500);
    expect((await unzip(displaced, "-p", "ssh/config")).toString()).toBe("first");
    const removed = await replaceAgentTypePublishSnapshot({ files: [], ssh: null });
    expect((await unzip(removed, "-p", "ssh/config")).toString()).toBe("replacement");
    expect((await readAgentTypePublishSnapshot()).ssh).toBeNull();
    const extracted = join(home, "extracted");
    expect(await Bun.spawn({ cmd: ["/usr/bin/unzip", "-q", removed, "-d", extracted] }).exited).toBe(0);
    expect((await stat(join(extracted, "ssh"))).mode & 0o777).toBe(0o500);
    expect((await readdir(root)).sort()).toEqual(["agent-types", "agent-types-backups"]);
  });

  test("rejects symlinks at the SSH root and within the tree on either side", async () => {
    await initPublishFixture();
    const outside = join(home, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "untouched"), "local");
    const incoming = { files: [], ssh: null };
    await symlink(outside, ssh);
    await expect(readAgentTypePublishSnapshot()).rejects.toThrow("requires a plain directory");
    await expect(replaceAgentTypePublishSnapshot(incoming)).rejects.toThrow("requires a plain directory");
    await rm(ssh);
    await mkdir(join(ssh, "nested"), { recursive: true });
    await symlink(join(outside, "untouched"), join(ssh, "nested", "alias"));
    await expect(readAgentTypePublishSnapshot()).rejects.toThrow("non-plain SSH entry");
    await expect(replaceAgentTypePublishSnapshot(incoming)).rejects.toThrow("non-plain SSH entry");
    expect(await readFile(join(outside, "untouched"), "utf-8")).toBe("local");
    expect(await readdir(root)).toContain("ssh");
    expect(await readdir(root)).toHaveLength(2);
    expect(await readdir(dir)).toEqual(["old.md"]);
  });

  test("rejects special SSH entries without blocking", async () => {
    await initPublishFixture();
    await mkdir(ssh);
    expect(await Bun.spawn({ cmd: ["/usr/bin/mkfifo", join(ssh, "pipe")] }).exited).toBe(0);
    await expect(readAgentTypePublishSnapshot()).rejects.toThrow("non-plain SSH entry");
    await expect(replaceAgentTypePublishSnapshot({ files: [], ssh: null })).rejects.toThrow("non-plain SSH entry");
    expect(await readdir(dir)).toEqual(["old.md"]);
  });

  test("validates paths, parents, entry kinds, modes and canonical base64 before replacement", async () => {
    for (const path of [
      "", ".", "..", "nested/../escape", "/absolute", "nested//file", "nested/", "nested\\file", "drive:file",
      "path\nfile", "path\u202Efile", "é".repeat(128), "a/".repeat(16) + "b", ("x".repeat(250) + "/").repeat(5) + "x",
    ]) {
      expect(() => validateAgentTypePublishSnapshot({
        files: [], ssh: { mode: 0o700, entries: [sshFile(path)] },
      })).toThrow("Invalid SSH snapshot path");
    }
    for (const [first, second] of [["script", "SCRIPT"], ["é", "e\u0301"]]) {
      expect(() => validateAgentTypePublishSnapshot({
        files: [], ssh: { mode: 0o700, entries: [sshFile(first!), sshFolder(second!)] },
      })).toThrow("Duplicate SSH snapshot path");
    }
    for (const parent of [sshFile("nested"), sshFolder("Nested")]) {
      expect(() => validateAgentTypePublishSnapshot({
        files: [], ssh: { mode: 0o700, entries: [parent, sshFile("nested/file")] },
      })).toThrow("Missing parent directory");
    }
    for (const mode of [-1, 0o1000, 0.5, "448"]) {
      expect(() => validateAgentTypePublishSnapshot({ files: [], ssh: { mode, entries: [] } })).toThrow("directory snapshot");
      expect(() => validateAgentTypePublishSnapshot({
        files: [], ssh: { mode: 0o700, entries: [{ ...sshFile("file"), mode }] },
      })).toThrow("Invalid SSH snapshot entry");
    }
    for (const content of ["Zg", "Zh==", "Zg==\n", "Zg===", "_w=="]) {
      await expect(replaceAgentTypePublishSnapshot({
        files: [], ssh: { mode: 0o700, entries: [{ ...sshFile("file"), content }] },
      })).rejects.toThrow("canonical base64");
    }
    expect(() => validateAgentTypePublishSnapshot({
      files: [], ssh: { mode: 0o700, entries: [{ path: "file", mode: 0o700, kind: "symlink" }] },
    })).toThrow("entry kind");
    expect(() => validateAgentTypePublishSnapshot({ files: [] })).toThrow("agent type publish snapshot");
    expect(await readdir(home)).toEqual([]);
  });

  test("bounds decoded sizes, encoded size and the number of SSH entries", async () => {
    const { maxEntries, maxFileBytes, maxTotalBytes } = SSH_DIRECTORY_SNAPSHOT_LIMITS;
    const wrap = (entries: (ReturnType<typeof sshFile> | ReturnType<typeof sshFolder>)[]) => ({
      files: [], ssh: { mode: 0o700, entries },
    });
    const maxFile = "x".repeat(maxFileBytes);
    const maxFiles = Array.from({ length: maxTotalBytes / maxFileBytes }, (_, i) => sshFile(`${i}`, maxFile));
    const extraDirs = Array.from({ length: maxEntries - maxFiles.length }, (_, i) => sshFolder(`dir-${i}`));
    const maxSnapshot = wrap([...maxFiles, ...extraDirs]);
    expect(() => validateAgentTypePublishSnapshot(maxSnapshot)).not.toThrow();
    expect(Buffer.byteLength(JSON.stringify(maxSnapshot.ssh))).toBeLessThanOrEqual(SSH_DIRECTORY_SNAPSHOT_MAX_BYTES);
    expect(() => validateAgentTypePublishSnapshot(wrap([...maxSnapshot.ssh.entries, sshFolder("extra")]))).toThrow("Too many SSH");
    expect(() => validateAgentTypePublishSnapshot(wrap([sshFile("extra", maxFile + "x")]))).toThrow("per-file byte limit");
    expect(() => validateAgentTypePublishSnapshot(wrap([...maxFiles, sshFile("extra", "x")]))).toThrow("total byte limit");

    await initPublishFixture();
    await mkdir(ssh);
    const local = join(ssh, "local");
    await writeFile(local, "");
    await truncate(local, maxFileBytes + 1);
    await expect(readAgentTypePublishSnapshot()).rejects.toThrow("per-file byte limit");
    await truncate(local, 2 * 1024 * 1024 + 1);
    await expect(replaceAgentTypePublishSnapshot({ files: [], ssh: null })).rejects.toThrow("per-file byte limit");
    await rm(local);
    for (let i = 0; i <= maxEntries; i++) await mkdir(join(ssh, `entry-${i}`));
    await expect(readAgentTypePublishSnapshot()).rejects.toThrow("Too many SSH snapshot entries");
    expect(await readdir(root)).toHaveLength(2);
    expect(await readdir(dir)).toEqual(["old.md"]);
  });

  test("retains both original trees on unpairing and on an in-place SSH edit after staging", async () => {
    await initPublishFixture();
    await mkdir(ssh);
    const script = join(ssh, "git-ssh");
    await writeFile(script, "old");
    const original = await readAgentTypePublishSnapshot();
    const incoming = { files: [], ssh: null };
    await expect(replaceAgentTypePublishSnapshot(incoming, async () => {
      const [archive] = await readdir(backups);
      expect((await unzip(join(backups, archive!), "-p", "ssh/git-ssh")).toString()).toBe("old");
      expect(await readFile(script, "utf-8")).toBe("old");
      expect(await readdir(dir)).toEqual(["old.md"]);
      throw new Error("Pairing ended");
    })).rejects.toThrow("Pairing ended");
    expect(await readAgentTypePublishSnapshot()).toEqual(original);
    expect(await readdir(backups)).toEqual([]);

    await expect(replaceAgentTypePublishSnapshot(incoming, async () => {
      await writeFile(script, "edited");
    })).rejects.toThrow('SSH entry "git-ssh" changed');
    expect(await readFile(script, "utf-8")).toBe("edited");
    expect(await readdir(dir)).toEqual(["old.md"]);
    expect(await readdir(backups)).toEqual([]);
  });

  test.each([true, false])("rolls back Markdown when the SSH install fails with existing Markdown %s", async existing => {
    if (existing) await initPublishFixture();
    else await mkdir(root);
    await mkdir(ssh);
    await writeFile(join(ssh, "old-config"), "ssh config");
    await chmod(ssh, 0o500);
    const oldDir = existing ? await stat(dir) : undefined;
    const incoming = { files: [{ name: "old.md", content: "new" }], ssh: { mode: 0o700, entries: [] } };
    await expect(replaceAgentTypePublishSnapshot(incoming, async () => {
      const stage = (await readdir(root)).find(name => name.startsWith(".ssh-publish-"))!;
      await rm(join(root, stage), { recursive: true });
    })).rejects.toThrow("Could not atomically replace the SSH directory");
    expect((await stat(ssh)).mode & 0o777).toBe(0o500);
    if (oldDir) {
      expect(await readdir(dir)).toEqual(["old.md"]);
      expect((await stat(dir)).ino).toBe(oldDir.ino);
      expect(await readFile(join(dir, "old.md"))).toEqual(Buffer.from("old"));
    } else {
      expect(await readdir(root)).not.toContain("agent-types");
    }
    expect(await readFile(join(ssh, "old-config"), "utf-8")).toBe("ssh config");
    expect(await readdir(backups)).toEqual([]);
    expect((await readdir(root)).sort()).toEqual(existing ? ["agent-types", "agent-types-backups", "ssh"] : ["agent-types-backups", "ssh"]);
  });

  test("serializes replacement and reading of the paired trees under the same lock", async () => {
    await initPublishFixture();
    const original = await readAgentTypePublishSnapshot();
    const settings = (value: string): AgentTypePublishSnapshot => ({
      files: [{ name: "worker.md", content: value }],
      ssh: { mode: 0o700, entries: [sshFile("config", value)] },
    });
    const a = settings("a");
    const b = settings("b");
    const [, observed] = await Promise.all([
      replaceAgentTypePublishSnapshot(a), readAgentTypePublishSnapshot(), replaceAgentTypePublishSnapshot(b),
    ]);
    expect([original, a, b]).toContainEqual(observed);
    expect([a, b]).toContainEqual(await readAgentTypePublishSnapshot());
  });
});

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
    const folder = join(dir, "folder.md");
    const nested = join(folder, "nested.md");
    const outside = join(home, "outside");
    const outsideChild = join(outside, "child");
    const sentinel = join(outsideChild, "sentinel");
    const directoryLink = join(folder, "outside");
    await mkdir(folder, { recursive: true });
    await mkdir(outsideChild, { recursive: true });
    await writeFile(sentinel, "outside", { mode: 0o600 });
    await chmod(outsideChild, 0o750);
    await chmod(outside, 0o500);
    await symlink(outside, directoryLink);
    await Bun.write(nested, "nested");
    await Bun.write(join(dir, "keep.txt"), "local");
    await Bun.write(join(dir, "_all.md"), "old layer\r\n");
    const oldBytes = Buffer.from([0xef, 0xbb, 0xbf, 0xff, 0x0a]);
    await Bun.write(join(dir, "obsolete.md"), oldBytes);
    await symlink("keep.txt", join(dir, "symlink.txt"));
    await chmod(dir, 0o750);
    await chmod(folder, 0o511);
    await chmod(nested, 0o640);
    await chmod(join(dir, "_all.md"), 0o640);
    const nestedInode = (await stat(nested)).ino;
    const keepInode = (await stat(join(dir, "keep.txt"))).ino;

    const incoming = [
      { name: "_all.md", content: "new layer\n" },
      { name: "helper.md", content: "" },
    ];
    const backup = await replaceAgentTypeFiles(incoming);

    expect(await Bun.file(join(dir, "_all.md")).text()).toBe("new layer\n");
    expect(await Bun.file(join(dir, "helper.md")).text()).toBe("");
    expect((await readdir(dir)).sort()).toEqual(["_all.md", "folder.md", "helper.md", "keep.txt", "symlink.txt"]);
    expect(await Bun.file(nested).text()).toBe("nested");
    expect(await Bun.file(join(dir, "keep.txt")).text()).toBe("local");
    expect(await readlink(join(dir, "symlink.txt"))).toBe("keep.txt");
    expect(await readlink(directoryLink)).toBe(outside);
    expect((await stat(outside)).mode & 0o777).toBe(0o500);
    expect((await stat(outsideChild)).mode & 0o777).toBe(0o750);
    expect(await readFile(sentinel)).toEqual(Buffer.from("outside"));
    expect((await stat(sentinel)).mode & 0o777).toBe(0o600);
    expect((await stat(dir)).mode & 0o777).toBe(0o750);
    expect((await stat(folder)).mode & 0o777).toBe(0o511);
    const nestedStat = await stat(nested);
    expect(nestedStat.ino).toBe(nestedInode);
    expect(nestedStat.mode & 0o777).toBe(0o640);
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
