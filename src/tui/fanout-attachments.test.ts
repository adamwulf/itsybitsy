import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { readdirSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPidAliveCtx, processStartEpochSecondsCtx } from "../agents";
import { resetUserHome, setUserHome } from "../home";
import { defaultPeerServiceDeps } from "../peers/service";
import * as runtimeNames from "../runtime-names";
import { useAttachmentTemp } from "../test-attachment-temp";
import { choosePaths } from "./attachment-prompt";
import { buildMultiSelectContent, MULTI_SELECT_WIDTH, type DialogState } from "./dialog-handler";
import { fanOutAttachmentPrompt, prepareFanOutAttachments, type FanOutAttachmentRequest, type FanOutPicker } from "./fanout-attachments";

let root: string;
let project: string;
let home: string;
let copies: string;
let staging: string;
let restoreTemp: () => void;
let stagingSpy: ReturnType<typeof spyOn<typeof runtimeNames, "transferStagingRoot">>;

beforeEach(async () => {
  // Outside /tmp, where the local rules offer files (as attachment-prompt.test.ts does).
  root = await mkdtemp(join(process.cwd(), ".fanout-test-"));
  project = join(root, "project");
  home = join(root, "home");
  copies = join(root, "copies");
  for (const dir of [project, home, copies]) await mkdir(dir);
  await Bun.write(join(home, ".itsybitsy/machine-name"), "sender");
  setUserHome(home);
  restoreTemp = useAttachmentTemp(copies);
  staging = await mkdtemp(join(tmpdir(), "ib-fanout-staging-"));
  stagingSpy = spyOn(runtimeNames, "transferStagingRoot").mockReturnValue(join(staging, "root"));
  processStartEpochSecondsCtx.set(() => 123);
});

afterEach(async () => {
  restoreTemp();
  stagingSpy.mockRestore();
  processStartEpochSecondsCtx.reset();
  isPidAliveCtx.reset();
  resetUserHome();
  await rm(root, { recursive: true, force: true });
  await rm(staging, { recursive: true, force: true });
});

/** The local copy directories made so far (the redirected /tmp/itsybitsy-attachments-XXXX). */
async function localCopyDirs() {
  return (await readdir(copies)).filter(name => name.startsWith("itsybitsy-attachments-"));
}

/** The outgoing peer staging directories that exist now. */
async function outgoingDirs() {
  return Array.fromAsync(new Bun.Glob("root/outgoing/*").scan({ cwd: staging, onlyFiles: false }));
}

async function file(dir: string, name: string, contents: string) {
  const path = join(dir, name);
  await writeFile(path, contents);
  return path;
}

/** A request whose picker checks `pick` (row paths; every row when "all") and records what it showed. */
function request(text: string, opts: Partial<FanOutAttachmentRequest> & { pick?: string[] | "all" | null } = {}) {
  const shown: FanOutPicker[] = [];
  const { pick = "all", ...rest } = opts;
  const req: FanOutAttachmentRequest = {
    text, checkout: project, localCount: 1, remoteCount: 0,
    choose: async picker => {
      shown.push(picker);
      if (pick === null) return null;
      return new Set(pick === "all" ? picker.paths : pick);
    },
    ...rest,
  };
  return { req, shown };
}

describe("which files the picker offers, and its title", () => {
  test("local recipients only: the local rules' files, titled Copy paths to /tmp", async () => {
    const notes = await file(project, "notes.txt", "notes");
    const tmp = await mkdtemp("/tmp/ib-fanout-tmp-");
    try {
      const shot = await file(tmp, "shot.png", "png");
      const { req, shown } = request(`read ${notes} and ${shot}`, { localCount: 2 });
      const result = (await prepareFanOutAttachments(req))!;
      expect(shown).toEqual([{ paths: [notes], prompt: "Copy paths to /tmp:" }]);
      const [dir] = await localCopyDirs();
      const copy = join(copies, dir!, "0", "notes.txt");
      // The /tmp file is not offered and stays as typed; a local agent reads it where it is.
      expect(result.localText).toBe(`read ${copy} and ${shot}`);
      expect(await Bun.file(copy).text()).toBe("notes");
      expect(result.remote).toEqual({ text: req.text, noPassthrough: false, files: [], filesDir: undefined, totalBytes: 0 });
      expect(await outgoingDirs()).toEqual([]);
    } finally { await rm(tmp, { recursive: true, force: true }); }
  });

  test("a /tmp file alone opens no picker for local recipients", async () => {
    const tmp = await mkdtemp("/tmp/ib-fanout-tmp-");
    try {
      const shot = await file(tmp, "shot.png", "png");
      const { req, shown } = request(`look at ${shot}`, { localCount: 3 });
      const result = (await prepareFanOutAttachments(req))!;
      expect(shown).toEqual([]);
      expect(result.localText).toBe(req.text);
      expect(await localCopyDirs()).toEqual([]);
    } finally { await rm(tmp, { recursive: true, force: true }); }
  });

  test("remote recipients only: the remote rules' files, /tmp included, attached and staged once", async () => {
    const notes = await file(project, "notes.txt", "notes");
    const tmp = await mkdtemp("/tmp/ib-fanout-tmp-");
    try {
      const shot = await file(tmp, "shot.png", "png");
      const { req, shown } = request(`read ${notes} and ${shot}`, { localCount: 0, remoteCount: 3 });
      const result = (await prepareFanOutAttachments(req))!;
      expect(shown).toHaveLength(1);
      expect(shown[0]!.paths).toEqual([notes, shot]);
      expect(shown[0]!.prompt).toBe("Send as attachments to 3 remote agents (0 bytes):");
      // Nothing is copied for local recipients when there are none.
      expect(result.localText).toBe(req.text);
      expect(await localCopyDirs()).toEqual([]);
      expect(result.remote.text).toBe(req.text);
      expect(result.remote.files.map(f => [f.name, f.size])).toEqual([["notes.txt", 5], ["shot.png", 3]]);
      expect(result.remote.files[0]!.spellings).toContain(notes);
      expect(result.remote.files[1]!.spellings).toContain(shot);
      expect(result.remote.totalBytes).toBe(8);
      expect(await Bun.file(join(result.remote.filesDir!, "0")).text()).toBe("notes");
      expect(await Bun.file(join(result.remote.filesDir!, "1")).text()).toBe("png");
      expect(await outgoingDirs()).toHaveLength(1);
      await result.release();
    } finally { await rm(tmp, { recursive: true, force: true }); }
  });

  test("local and remote recipients: either set, each kind by its own rule", async () => {
    const notes = await file(project, "notes.txt", "notes");
    const tmp = await mkdtemp("/tmp/ib-fanout-tmp-");
    try {
      const shot = await file(tmp, "shot.png", "png");
      const { req, shown } = request(`read ${notes} and ${shot}`, { localCount: 2, remoteCount: 1 });
      const result = (await prepareFanOutAttachments(req))!;
      expect(shown[0]!.paths).toEqual([notes, shot]);
      expect(shown[0]!.prompt).toBe("Send as attachments to 1 remote agent (0 bytes):");
      // Local: the checked project file becomes its copy, the /tmp file stays as typed.
      const [dir] = await localCopyDirs();
      expect(result.localText).toBe(`read ${join(copies, dir!, "0", "notes.txt")} and ${shot}`);
      // Remote: both files attach, against the original text.
      expect(result.remote.text).toBe(req.text);
      expect(result.remote.files.map(f => f.name)).toEqual(["notes.txt", "shot.png"]);
      await result.release();
    } finally { await rm(tmp, { recursive: true, force: true }); }
  });

  test("an unchecked row stays as typed for both kinds", async () => {
    const notes = await file(project, "notes.txt", "notes");
    const plan = await file(project, "plan.md", "plan");
    const { req } = request(`read ${notes} and ${plan}`, { localCount: 1, remoteCount: 1, pick: [plan] });
    const result = (await prepareFanOutAttachments(req))!;
    const [dir] = await localCopyDirs();
    expect(result.localText).toBe(`read ${notes} and ${join(copies, dir!, "0", "plan.md")}`);
    expect(result.remote.files.map(f => f.name)).toEqual(["plan.md"]);
    await result.release();
  });

  test("nothing checked stages nothing and sends the text unchanged", async () => {
    const notes = await file(project, "notes.txt", "notes");
    const { req } = request(`read ${notes}`, { localCount: 1, remoteCount: 2, pick: [] });
    const result = (await prepareFanOutAttachments(req))!;
    expect(result.localText).toBe(req.text);
    expect(result.remote.files).toEqual([]);
    expect(await localCopyDirs()).toEqual([]);
    expect(await outgoingDirs()).toEqual([]);
  });

  test("a message with no files opens no picker", async () => {
    const { req, shown } = request("hello /nonexistent/x.png and world", { localCount: 1, remoteCount: 1 });
    const result = (await prepareFanOutAttachments(req))!;
    expect(shown).toEqual([]);
    expect(result.localText).toBe(req.text);
    expect(result.remote).toEqual({ text: req.text, noPassthrough: false, files: [], filesDir: undefined, totalBytes: 0 });
  });

  test("a leading path sets noPassthrough for remote recipients, as a single remote send does", async () => {
    const notes = await file(project, "notes.txt", "notes");
    const { req } = request(`${notes} is ready`, { localCount: 0, remoteCount: 1, pick: [] });
    expect((await prepareFanOutAttachments(req))!.remote.noPassthrough).toBe(true);
  });
});

describe("relative paths", () => {
  test("with a checkout they resolve against it, for both kinds", async () => {
    await file(project, "live.ts", "live");
    for (const counts of [{ localCount: 1, remoteCount: 0 }, { localCount: 0, remoteCount: 1 }, { localCount: 1, remoteCount: 1 }]) {
      const { req, shown } = request("see ./live.ts", { ...counts, pick: [] });
      await prepareFanOutAttachments(req);
      expect(shown.map(p => p.paths)).toEqual([["./live.ts"]]);
    }
  });

  test("without a checkout they are not offered, and never resolve against the working directory", async () => {
    // ./package.json names a file in this process's working directory.
    expect(await Bun.file(join(process.cwd(), "package.json")).exists()).toBe(true);
    for (const counts of [{ localCount: 1, remoteCount: 0 }, { localCount: 0, remoteCount: 1 }, { localCount: 1, remoteCount: 1 }]) {
      const { req, shown } = request("see ./package.json", { ...counts, checkout: undefined });
      const result = (await prepareFanOutAttachments(req))!;
      expect(shown).toEqual([]);
      expect(result.localText).toBe(req.text);
    }
    // An absolute path is still offered without a checkout.
    const notes = await file(project, "notes.txt", "notes");
    const { req, shown } = request(`see ./package.json and ${notes}`, { checkout: undefined, pick: [] });
    await prepareFanOutAttachments(req);
    expect(shown.map(p => p.paths)).toEqual([[notes]]);
  });
});

test("two spellings of one file make one row, rewritten in both for local and carried in both for remote", async () => {
  const live = await file(project, "live.ts", "live");
  const text = `compare ./live.ts with ${live}`;
  for (const counts of [{ localCount: 1, remoteCount: 0 }, { localCount: 1, remoteCount: 2 }]) {
    const { req, shown } = request(text, counts);
    const before = await localCopyDirs();
    const result = (await prepareFanOutAttachments(req))!;
    expect(shown.map(p => p.paths)).toEqual([["./live.ts"]]);
    const made = (await localCopyDirs()).filter(dir => !before.includes(dir));
    expect(made).toHaveLength(1);
    const copy = join(copies, made[0]!, "0", "live.ts");
    expect(result.localText).toBe(`compare ${copy} with ${copy}`);
    if (counts.remoteCount) {
      expect(result.remote.files).toHaveLength(1);
      expect(result.remote.files[0]!.spellings).toEqual(expect.arrayContaining(["./live.ts", live]));
    }
    await result.release();
  }
});

describe("the remote title", () => {
  test("counts the checked files' bytes once per remote recipient as rows are checked", async () => {
    const big = await file(project, "big.bin", "x".repeat(1000));
    const small = await file(project, "small.bin", "y".repeat(200));
    const { req, shown } = request(`${big} ${small}`, { localCount: 1, remoteCount: 3, pick: [] });
    await prepareFanOutAttachments(req);
    const { promptFor } = shown[0]!;
    expect(promptFor!([false, false])).toBe("Send as attachments to 3 remote agents (0 bytes):");
    expect(promptFor!([true, false])).toBe("Send as attachments to 3 remote agents (3000 bytes):");
    expect(promptFor!([true, true])).toBe("Send as attachments to 3 remote agents (3600 bytes):");
  });

  test("is singular for one remote agent", () => {
    expect(fanOutAttachmentPrompt(1, 1000)).toBe("Send as attachments to 1 remote agent (1000 bytes):");
    expect(fanOutAttachmentPrompt(2, 1000)).toBe("Send as attachments to 2 remote agents (2000 bytes):");
  });

  test("follows Space in the real path dialog", async () => {
    const big = await file(project, "big.bin", "x".repeat(1000));
    let dialog: Extract<NonNullable<DialogState>, { type: "multi-select" }> | undefined;
    const { req } = request(big, { localCount: 0, remoteCount: 2 });
    req.choose = picker => {
      const chosen = choosePaths({ ...picker, showDialog: d => { dialog = d as typeof dialog; }, closeDialog: () => {} });
      const title = () => buildMultiSelectContent(dialog!, MULTI_SELECT_WIDTH - 4).title;
      expect(title()).toBe("Send as attachments to 2 remote agents (0 bytes):");
      dialog!.checked[0] = true;
      expect(title()).toBe("Send as attachments to 2 remote agents (2000 bytes):");
      dialog!.onSubmit([0]);
      return chosen;
    };
    const result = (await prepareFanOutAttachments(req))!;
    expect(result.remote.totalBytes).toBe(1000);
    await result.release();
  });
});

test("cancel resolves null and stages nothing", async () => {
  const notes = await file(project, "notes.txt", "notes");
  for (const counts of [{ localCount: 1, remoteCount: 0 }, { localCount: 0, remoteCount: 1 }, { localCount: 1, remoteCount: 1 }]) {
    const { req, shown } = request(`read ${notes}`, { ...counts, pick: null });
    expect(await prepareFanOutAttachments(req)).toBeNull();
    expect(shown).toHaveLength(1);
  }
  expect(await localCopyDirs()).toEqual([]);
  expect(await outgoingDirs()).toEqual([]);
});

test("one staging serves every remote recipient, and release removes it once", async () => {
  const notes = await file(project, "notes.txt", "notes");
  const errors: unknown[] = [];
  const { req } = request(`read ${notes}`, { localCount: 0, remoteCount: 5, onCleanupError: err => errors.push(err) });
  const result = (await prepareFanOutAttachments(req))!;
  expect(await outgoingDirs()).toHaveLength(1);
  expect(await Bun.file(join(result.remote.filesDir!, "0")).text()).toBe("notes");
  await Promise.all([result.release(), result.release()]);
  await result.release();
  expect(await outgoingDirs()).toEqual([]);
  expect(errors).toEqual([]);
});

describe("discardLocalCopy", () => {
  test("removes the local copy once, and leaves the remote staging to release", async () => {
    const notes = await file(project, "notes.txt", "notes");
    const errors: unknown[] = [];
    const { req } = request(`read ${notes}`, { localCount: 2, remoteCount: 1, onCleanupError: err => errors.push(err) });
    const result = (await prepareFanOutAttachments(req))!;
    expect(await localCopyDirs()).toHaveLength(1);
    await Promise.all([result.discardLocalCopy(), result.discardLocalCopy()]);
    await result.discardLocalCopy();
    expect(await localCopyDirs()).toEqual([]);
    expect(await outgoingDirs()).toHaveLength(1);
    await result.release();
    expect(await outgoingDirs()).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("does nothing when nothing was copied", async () => {
    const notes = await file(project, "notes.txt", "notes");
    // No files named; one checked for remote recipients only; nothing checked.
    for (const opts of [{ text: "no files here" }, { text: `read ${notes}`, localCount: 0, remoteCount: 1 }, { text: `read ${notes}`, pick: [] }]) {
      const { text, ...rest } = opts;
      const { req } = request(text, rest);
      const result = (await prepareFanOutAttachments(req))!;
      await result.discardLocalCopy();
      await result.release();
    }
    expect(await localCopyDirs()).toEqual([]);
    expect(await outgoingDirs()).toEqual([]);
  });

  test("a copy it cannot remove goes to onCleanupError, and it still resolves", async () => {
    const notes = await file(project, "notes.txt", "notes");
    const errors: unknown[] = [];
    const { req } = request(`read ${notes}`, { onCleanupError: err => errors.push(err) });
    const result = (await prepareFanOutAttachments(req))!;
    const failure = new Error("EBUSY: resource busy");
    const api: { rm(path: string, opts?: object): Promise<void> } = fsp;
    const removal = spyOn(api, "rm").mockImplementationOnce(async () => { throw failure; });
    try {
      await result.discardLocalCopy();
    } finally {
      removal.mockRestore();
    }
    expect(errors).toEqual([failure]);
    expect(await localCopyDirs()).toHaveLength(1);
  });
});

test("release with nothing staged does nothing", async () => {
  const { req } = request("no files here", { localCount: 1, remoteCount: 1 });
  const result = (await prepareFanOutAttachments(req))!;
  await result.release();
  await result.release();
});

// A quit cut off at the dashboard's 2 s bound exits before release() (SPEC §20.5 "Shutdown").
describe("a remote staging its process never released", () => {
  test("stays while this process owns it, and the service's startup recovery removes it once the owner is gone", async () => {
    const notes = await file(project, "notes.txt", "notes");
    const recover = defaultPeerServiceDeps("sender", () => {}, () => ({ coordinator: null, repos: [], agents: [], questions: [] }), () => {}, null, join(staging, "root")).recoverTransfers!;
    const stage = async () => {
      await prepareFanOutAttachments(request(`read ${notes}`, { localCount: 0, remoteCount: 2 }).req);
      const [dir] = await outgoingDirs();
      expect(dir).toMatch(/^root\/outgoing\/snapshot-[a-zA-Z0-9]{6}$/);
      expect(await Bun.file(join(staging, dir!, "owner.json")).json()).toEqual({ pid: process.pid, start: 123 });
      return dir!;
    };
    const kept = await stage();
    await recover();
    expect(await outgoingDirs()).toEqual([kept]);
    // Its PID now names a process with another start time, as after ib watch exited and the PID was reused.
    processStartEpochSecondsCtx.set(() => 124);
    await recover();
    expect(await outgoingDirs()).toEqual([]);
    // Its PID names no process.
    processStartEpochSecondsCtx.set(() => 123);
    await stage();
    isPidAliveCtx.set(pid => pid !== process.pid);
    await recover();
    expect(await outgoingDirs()).toEqual([]);
  });
});

describe("staging failures", () => {
  test("a failed local copy removes what it copied and rejects with Failed to copy attachments", async () => {
    const first = await file(project, "first.txt", "first");
    const second = await file(project, "second.txt", "second");
    const { req } = request(`${first} ${second}`, { localCount: 1, remoteCount: 1 });
    const choose = req.choose;
    // The second file vanishes after the picker lists it, so its copy fails after the first one's.
    req.choose = async picker => { const chosen = await choose(picker); await rm(second); return chosen; };
    await expect(prepareFanOutAttachments(req)).rejects.toThrow(/^Failed to copy attachments: .*ENOENT/);
    expect(await localCopyDirs()).toEqual([]);
    expect(await outgoingDirs()).toEqual([]);
  });

  test("a failed peer staging removes the local copy too and rejects with its own reason", async () => {
    const notes = await file(project, "notes.txt", "notes");
    processStartEpochSecondsCtx.set(() => null);
    const { req } = request(`read ${notes}`, { localCount: 1, remoteCount: 2 });
    await expect(prepareFanOutAttachments(req)).rejects.toThrow("Cannot verify the outgoing attachment owner");
    expect(await localCopyDirs()).toEqual([]);
    expect(await outgoingDirs()).toEqual([]);
  });
});

describe("abort", () => {
  test("an aborted signal rejects before any picker", async () => {
    const notes = await file(project, "notes.txt", "notes");
    const controller = new AbortController();
    controller.abort(new Error("shutting down"));
    const { req, shown } = request(`read ${notes}`, { localCount: 1, remoteCount: 1, signal: controller.signal });
    await expect(prepareFanOutAttachments(req)).rejects.toThrow("shutting down");
    expect(shown).toEqual([]);
  });

  test("an abort while the picker is open rejects and stages nothing", async () => {
    const notes = await file(project, "notes.txt", "notes");
    const controller = new AbortController();
    const { req } = request(`read ${notes}`, { localCount: 1, remoteCount: 1, signal: controller.signal });
    const choose = req.choose;
    req.choose = async picker => { const chosen = await choose(picker); controller.abort(new Error("cancelled")); return chosen; };
    await expect(prepareFanOutAttachments(req)).rejects.toThrow("cancelled");
    expect(await localCopyDirs()).toEqual([]);
    expect(await outgoingDirs()).toEqual([]);
  });

  test("an abort during the peer staging removes the local copy and the staging", async () => {
    const notes = await file(project, "notes.txt", "notes");
    const controller = new AbortController();
    const { req } = request(`read ${notes}`, { localCount: 1, remoteCount: 1, signal: controller.signal });
    // The peer staging looks up its root as it starts, after the local copy: abort there.
    const copiesWhenAborted: string[][] = [];
    stagingSpy.mockImplementation(() => {
      copiesWhenAborted.push(readdirSync(copies).filter(name => name.startsWith("itsybitsy-attachments-")));
      controller.abort(new Error("cancelled"));
      return join(staging, "root");
    });
    await expect(prepareFanOutAttachments(req)).rejects.toThrow("cancelled");
    expect(copiesWhenAborted.length).toBeGreaterThan(0);
    expect(copiesWhenAborted[0]).toHaveLength(1);
    expect(await localCopyDirs()).toEqual([]);
    expect(await outgoingDirs()).toEqual([]);
  });
});
