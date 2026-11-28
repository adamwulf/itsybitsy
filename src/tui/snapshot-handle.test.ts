/**
 * `S` on a remote agent from the viewer's side (plan Phase 10, SPEC §20.4
 * "Remote snapshots", §20.5): handleSnapshot through the remote handle, with
 * the dashboard's two requests (ctx.runRemoteSnapshot,
 * ctx.runRemoteSnapshotNote) scripted. The viewer writes its own copy in a
 * temp snapshots folder; the local `S` is covered in agent-actions.test.ts.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { snapshotsDir, snapshotTexts } from "../agent-snapshot";
import type { RemoteEntry } from "../agents";
import { resetUserConfigPath, setUserConfigPath } from "../config";
import { SNAPSHOT_WIDTH_LIMITS, type RemoteSnapshotReply } from "../peers/remote-snapshot";
import { waitFor } from "../test-utils";
import { handleSnapshot, type ActionCtx } from "./agent-actions";
import { MIN_TERMINAL_WIDTH } from "./dashboard";
import type { DialogState } from "./dialog-handler";
import { MAX_SIDEBAR } from "./sidebar";
import { MIN_LEFT_WIDTH } from "./split-pane";
import { assertDialog } from "./test-helpers";
import { leftPaneWidth, mainWidth, PINNED_TMUX_WIDTH } from "./widths";

const PEER_B = "b2".repeat(32);
const SHORT = PEER_B.slice(0, 10);

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ib-snapshot-handle-"));
  setUserConfigPath(join(root, "home", ".itsybitsy", "config.json"));
});
afterEach(async () => {
  resetUserConfigPath();
  await rm(root, { recursive: true, force: true });
});

type RemoteAgentRow = Extract<RemoteEntry, { kind: "remote-agent" }>;

function remoteRow(id = "worker-abc", overrides: Partial<RemoteAgentRow["remote"]> = {}): RemoteAgentRow {
  return {
    kind: "remote-agent", peerId: PEER_B, peerName: "Laptop B", connector: "", linkStatus: "connected", orphaned: false,
    remote: {
      id, nickname: null, repoName: "ItsyBitsy", repoRegistryName: "itsybitsy", repoPath: "/remote/itsybitsy", state: "running",
      agentType: "worker", manager: null, createdEpoch: 0, model: null, icon: "⚙", summary: "", sandbox: "disabled" as const, ...overrides,
    },
  };
}

const REPLY: RemoteSnapshotReply = {
  name: "snapshot-2026-11-27T10-11-12-345Z-waiting", state: "waiting", reason: "WAITING in last 15 lines", capture: "the agent's pane\nWAITING\n",
};

/**
 * The context handleSnapshot and the remote handle read, with `row`
 * selected. The two requests are scripted: `snapshots` and `notes` hold each
 * call and settle it when the test says.
 */
function remoteCtx(row: RemoteAgentRow, paneWidth = 40) {
  let dialog: DialogState = null;
  let selection: RemoteEntry | null = row;
  const notices: [string, string][] = [];
  const snapshots: { row: RemoteAgentRow; width: number; reply: PromiseWithResolvers<RemoteSnapshotReply> }[] = [];
  const notes: { row: RemoteAgentRow; name: string; note: string; done: PromiseWithResolvers<void> }[] = [];
  const actions: Promise<void>[] = [];
  const ctx = {
    get dialog() { return dialog; },
    get remoteSelection() { return selection; },
    repos: [],
    peerService: null,
    tui: null,
    agentTree: { selectedAgent: null, machineName: "studio" },
    getSnapshotPaneWidth: () => paneWidth,
    setNotice: (text: string, kind: string) => { notices.push([text, kind]); },
    showDialog: (d: NonNullable<DialogState>) => { dialog = d; },
    closeDialog: () => { dialog = null; },
    executeAndRefresh: (fn: () => Promise<void>) => {
      const action = fn();
      actions.push(action);
      return action;
    },
    runRemoteSnapshot: (r: RemoteAgentRow, width: number) => {
      const reply = Promise.withResolvers<RemoteSnapshotReply>();
      snapshots.push({ row: r, width, reply });
      return reply.promise;
    },
    runRemoteSnapshotNote: (r: RemoteAgentRow, name: string, note: string) => {
      const done = Promise.withResolvers<void>();
      notes.push({ row: r, name, note, done });
      return done.promise;
    },
  } as unknown as ActionCtx;
  return {
    ctx, notices, snapshots, notes,
    get dialog() { return dialog; },
    select(entry: RemoteEntry | null) { selection = entry; },
    showOther() { dialog = { type: "help", lines: ["help"] }; },
    flush: () => Promise.all(actions),
  };
}

const copies = () => readdir(snapshotsDir()).then(names => names.sort(), () => [] as string[]);

/** Wait until `check` holds: the handle's continuations are microtasks and file writes. */
const until = (check: () => boolean | Promise<boolean>, what: string) => waitFor(check, { message: what });

describe("S on a remote agent", () => {
  test("asks the row's machine at the center pane's width, writes this machine's copy, then shows the local notice and note dialog naming the copy", async () => {
    const row = remoteRow();
    const side = remoteCtx(row, 20);
    handleSnapshot(side.ctx);
    // One request, for that row, at the pane's width; nothing is shown or written until it answers.
    expect(side.snapshots.map(({ row: r, width }) => [r, width])).toEqual([[row, 20]]);
    expect(side.notices).toEqual([]);
    side.snapshots[0]!.reply.resolve(REPLY);
    await until(() => side.dialog !== null, "the note dialog");

    const [copy] = side.notices.at(-1)![0].match(/snapshot-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-waiting/)!;
    expect(side.notices).toEqual([[`Snapshot saved: ${copy} (state: waiting)`, "info"]]);
    const dialog = assertDialog(side.dialog, "textarea");
    expect(dialog.prompt).toBe(`Note for ${copy} (empty to skip):`);
    const prefix = `${SHORT}-itsybitsy-worker-abc-${copy}`;
    expect(await copies()).toEqual([`${prefix}-unwrapped.txt`, `${prefix}-wrapped.txt`]);
    const bodies = snapshotTexts(REPLY.state, REPLY.reason, REPLY.capture, 20);
    expect(await Bun.file(join(snapshotsDir(), `${prefix}-unwrapped.txt`)).text()).toBe(bodies.unwrapped);
    expect(await Bun.file(join(snapshotsDir(), `${prefix}-wrapped.txt`)).text()).toBe(bodies.wrapped);

    // The note: to its machine under the host's own name, then next to this machine's copy.
    dialog.onSubmit("  remember this  ");
    expect(side.dialog).toBeNull();
    await until(() => side.notes.length === 1, "the note request");
    expect(side.notes.map(({ row: r, name, note }) => [r, name, note])).toEqual([[row, REPLY.name, "remember this"]]);
    expect(await copies()).not.toContain(`${prefix}-note.txt`);
    side.notes[0]!.done.resolve();
    await side.flush();
    expect(await Bun.file(join(snapshotsDir(), `${prefix}-note.txt`)).text()).toBe("remember this\n");
    expect(side.notices.at(-1)).toEqual([`Snapshot + note saved: ${copy}`, "info"]);
  });

  test.each([[5000, 1000], [10, 17]])("the width sent and wrapped at is clamped into 17–1000: a %i-column pane is %i", async (pane, sent) => {
    const side = remoteCtx(remoteRow(), pane);
    handleSnapshot(side.ctx);
    expect(side.snapshots[0]!.width).toBe(sent);
    side.snapshots[0]!.reply.resolve(REPLY);
    await until(() => side.dialog !== null, "the note dialog");
    const wrapped = (await copies()).find(name => name.endsWith("-wrapped.txt"))!;
    expect(await Bun.file(join(snapshotsDir(), wrapped)).text()).toContain(`Pane width: ${sent}\n`);
  });

  test("the width's floor is the narrowest center pane a dashboard draws: its minimum terminal with the widest sidebar", () => {
    const narrowest = leftPaneWidth(mainWidth(MIN_TERMINAL_WIDTH, MAX_SIDEBAR), MIN_LEFT_WIDTH);
    expect<{ min: number; max: number }>(SNAPSHOT_WIDTH_LIMITS).toEqual({ min: narrowest, max: PINNED_TMUX_WIDTH });
    expect(narrowest).toBe(17);
  });

  test("an empty note sends nothing: Snapshot saved, no note", async () => {
    const side = remoteCtx(remoteRow());
    handleSnapshot(side.ctx);
    side.snapshots[0]!.reply.resolve(REPLY);
    await until(() => side.dialog !== null, "the note dialog");
    const copy = side.notices[0]![0].slice("Snapshot saved: ".length, -" (state: waiting)".length);
    assertDialog(side.dialog, "textarea").onSubmit(" \n ");
    expect(side.notices.at(-1)).toEqual([`Snapshot saved: ${copy} (no note)`, "info"]);
    await side.flush();
    expect(side.notes).toEqual([]);
    expect((await copies()).some(name => name.endsWith("-note.txt"))).toBe(false);
  });

  test("a note its machine refuses is the local Note save error, and no note is written here", async () => {
    const side = remoteCtx(remoteRow());
    handleSnapshot(side.ctx);
    side.snapshots[0]!.reply.resolve(REPLY);
    await until(() => side.dialog !== null, "the note dialog");
    assertDialog(side.dialog, "textarea").onSubmit("n");
    await until(() => side.notes.length === 1, "the note request");
    side.notes[0]!.done.reject(new Error("Note too long: its request is over 4096 bytes"));
    await side.flush();
    expect(side.notices.at(-1)).toEqual(["Note save error: Note too long: its request is over 4096 bytes", "error"]);
    expect((await copies()).some(name => name.endsWith("-note.txt"))).toBe(false);
  });

  test("its machine's empty capture is the local No tmux output captured; any other refusal a Snapshot error; neither writes a copy", async () => {
    for (const [reason, notice] of [
      ["No tmux output captured", "No tmux output captured"],
      ["Agent not found", "Snapshot error: Agent not found"],
      ["busy, try again", "Snapshot error: busy, try again"],
    ] as const) {
      const side = remoteCtx(remoteRow());
      handleSnapshot(side.ctx);
      side.snapshots[0]!.reply.reject(new Error(reason));
      await until(() => side.notices.length > 0, "the notice");
      expect(side.notices).toEqual([[notice, "error"]]);
      expect(side.dialog).toBeNull();
    }
    expect(await copies()).toEqual([]);
  });

  test.each(["opens another dialog", "selects another row"] as const)(
    "an answer that arrives after the viewer %s writes the copy and shows its notice, but opens no note dialog", async (meanwhile) => {
      const side = remoteCtx(remoteRow());
      handleSnapshot(side.ctx);
      if (meanwhile === "opens another dialog") side.showOther();
      else side.select(remoteRow("manager-def"));
      side.snapshots[0]!.reply.resolve(REPLY);
      await until(() => side.notices.length > 0, "the notice");
      expect(side.notices[0]![0]).toStartWith("Snapshot saved: snapshot-");
      expect(side.dialog?.type ?? null).toBe(meanwhile === "opens another dialog" ? "help" : null);
      expect(await copies()).toHaveLength(2);
    });

  test("a symlinked snapshots folder here refuses the copy as a Snapshot error, with nothing written in the link's target", async () => {
    const target = join(root, "elsewhere");
    await mkdir(target);
    await mkdir(dirname(snapshotsDir()), { recursive: true });
    await symlink(target, snapshotsDir());
    const side = remoteCtx(remoteRow());
    handleSnapshot(side.ctx);
    side.snapshots[0]!.reply.resolve(REPLY);
    await until(() => side.notices.length > 0, "the notice");
    expect(side.notices).toEqual([["Snapshot error: Snapshot directory is not a plain directory", "error"]]);
    expect(side.dialog).toBeNull();
    expect(await readdir(target)).toEqual([]);
  });

  test("a row whose id could name no file is refused before any request", async () => {
    const side = remoteCtx(remoteRow("../../etc"));
    handleSnapshot(side.ctx);
    await until(() => side.notices.length > 0, "the notice");
    expect(side.notices).toEqual([["Snapshot error: Invalid remote agent id", "error"]]);
    expect(side.snapshots).toEqual([]);
    expect(await copies()).toEqual([]);
  });

  test("a hostile reply's name and state never reach a path or the notice", async () => {
    const side = remoteCtx(remoteRow());
    handleSnapshot(side.ctx);
    side.snapshots[0]!.reply.resolve({ ...REPLY, name: "../../../../tmp/x", state: "../../y" });
    await until(() => side.dialog !== null, "the note dialog");
    const [notice] = side.notices[0]!;
    expect(notice).toMatch(/^Snapshot saved: snapshot-[0-9TZ-]+-unknown \(state: unknown\)$/);
    expect((await copies()).every(name => name.startsWith(`${SHORT}-itsybitsy-worker-abc-snapshot-`) && name.includes("-unknown-"))).toBe(true);
    // The host's name goes back to the host only, which checks it against its own grammar.
    assertDialog(side.dialog, "textarea").onSubmit("n");
    await until(() => side.notes.length === 1, "the note request");
    expect(side.notes[0]!.name).toBe("../../../../tmp/x");
  });
});
