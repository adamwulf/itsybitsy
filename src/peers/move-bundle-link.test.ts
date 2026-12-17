import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, realpath, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import type { Agent } from "../agents";
import type { RepoEntry } from "../registry";
import { irohAddonLoaderCtx } from "./iroh";
import { bundleAgentCommits, MOVE_BUNDLE_OP, MOVE_BUNDLE_PHASE_DEADLINE_MS, pullAgentBundle, receiveMoveBundle, type MoveBundleDeps } from "./move-bundle";
import { importAgentBundle, incomingCommitsRef, type RunCommand } from "./move-commits";
import { PEER_CLOSE, PeerErrorReply, requestMoveBundle, requestMoveBundleFetch, serveTrustedConnection } from "./peer-link";
import { encodeFrameHeader } from "./send-frame";
import { createFakeClock, createMemoryLink } from "./test-pair-transport";
import { waitFor } from "../test-utils";

// Each test runs dozens of git commands: on a loaded machine that takes longer than bun's 5 s default.
setDefaultTimeout(30_000);

const ID_A = "a1".repeat(32);
const ID_B = "b2".repeat(32);

beforeEach(() => {
  irohAddonLoaderCtx.set(async () => {
    throw new Error("a move-bundle test loaded the iroh addon");
  });
});
afterEach(() => irohAddonLoaderCtx.reset());

const run: RunCommand = async (cmd, signal) => {
  signal?.throwIfAborted();
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, exitCode };
};

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await run(["git", "-C", cwd, ...args]);
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

const commit = (cwd: string, message: string) =>
  git(cwd, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", message);

/**
 * Two machines' copies of repo `app`: the source has main 0..2 and agent
 * worker-1's branch with two commits on it; the target is a clone at main 1.
 */
async function machines(dir: string) {
  const source = join(dir, "source", "app");
  await run(["git", "init", "-q", "-b", "main", source]);
  const main: string[] = [];
  for (let n = 0; n < 3; n++) { await commit(source, `main ${n}`); main.push(await git(source, "rev-parse", "HEAD")); }
  const target = join(dir, "target", "app");
  await run(["git", "clone", "-q", "--no-local", source, target]);
  await git(target, "reset", "-q", "--hard", main[1]!);
  await git(target, "remote", "remove", "origin");
  await git(target, "reflog", "expire", "--expire=now", "--all");
  await git(target, "gc", "-q", "--prune=now");
  await git(source, "checkout", "-q", "-b", "agent/worker-1");
  await commit(source, "agent 1");
  await commit(source, "agent 2");
  const head = await git(source, "rev-parse", "HEAD");
  await git(source, "checkout", "-q", "main");
  return { source, target, main, head };
}

/** One machine's move-bundle deps over its own copy of `app`. */
function depsFor(repoPath: string): MoveBundleDeps {
  return {
    listRepos: async () => [{ path: repoPath, name: "app" } as RepoEntry],
    resolveAgent: async id => ({ agent: id === "worker-1" ? { id, meta: {} } as Agent : null }),
    run,
  };
}

/** B serves the trusted ALPN with bundle deps over `repoPath`. */
function serve(repoPath: string, deps = depsFor(repoPath)) {
  const link = createMemoryLink(ID_A, ID_B);
  const clock = createFakeClock();
  const logs: string[] = [];
  // The body bytes the push receiver has taken in, as its progress reports them.
  const received = { bytes: 0 };
  const done = serveTrustedConnection(link.b, {
    setTimer: clock.setTimer,
    now: clock.now,
    peerName: async () => "Alice",
    snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }),
    receiveMoveBundle: (header, body, options, stillPaired, bodyIn, phaseDone) => receiveMoveBundle(header, body,
      { ...options, onProgress: bytes => { received.bytes = bytes; options.onProgress?.(bytes); } }, stillPaired, deps, bodyIn, phaseDone),
    bundleAgentCommits: (request, signal) => bundleAgentCommits(request, deps, signal),
    log: line => logs.push(line),
  });
  return { link, clock, logs, done, received };
}

describe("carrying commits over the trusted link", () => {
  test("a pushed bundle lands in the receiving machine's hidden ref", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-bundle-link-")));
    const { source, target, main, head } = await machines(dir);
    const side = serve(target);
    try {
      const bundle = await bundleAgentCommits({ repo: "app", id: "worker-1", shared: main[1]! }, depsFor(source));
      try {
        const carried = await requestMoveBundle(side.link.a, { op: MOVE_BUNDLE_OP, repo: "APP", id: "worker-1", shared: main[1]!, size: bundle.size, sha256: bundle.sha256! },
          bundle.head, bundle.dir, "laptop-b", side.clock.setTimer);
        expect(carried).toEqual({ head, ref: incomingCommitsRef("worker-1") });
      } finally { await bundle.cleanup(); }
      expect(await git(target, "rev-parse", incomingCommitsRef("worker-1"))).toBe(head);
      expect(side.logs).toContain(`peer link: Alice carried the commits of worker-1 into APP (${head.slice(0, 10)})`);
    } finally {
      side.link.a.close(PEER_CLOSE.done, "done");
      await side.done;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the receiver says the body is in before it stores it, so the sender's wait starts again for the store", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-bundle-link-")));
    const { source, target, main, head } = await machines(dir);
    // The store waits at `git bundle unbundle` until the receipt has been read.
    const release = Promise.withResolvers<void>();
    const held: RunCommand = async (cmd, signal) => {
      if (cmd.includes("unbundle")) await release.promise;
      return run(cmd, signal);
    };
    const side = serve(target, { ...depsFor(target), run: held });
    try {
      const bundle = await bundleAgentCommits({ repo: "app", id: "worker-1", shared: main[1]! }, depsFor(source));
      try {
        const stream = await side.link.a.openBi();
        await stream.writeAll(encodeFrameHeader({ op: MOVE_BUNDLE_OP, repo: "app", id: "worker-1", shared: main[1]!, size: bundle.size, sha256: bundle.sha256 }));
        await stream.writeAll(new Uint8Array(await Bun.file(bundle.file!).arrayBuffer()));
        await stream.finish();
        // Progress spaces while the body arrived, then the newline, while the store has not yet run.
        let first: number[] = [];
        while (!first.includes(0x0a)) {
          const chunk = await stream.read(16);
          if (!chunk.length) throw new Error(`The reply ended before the receipt: ${new TextDecoder().decode(Uint8Array.from(first))}`);
          first = [...first, ...chunk];
        }
        expect(first.filter(byte => byte !== 0x20)).toEqual([0x0a]);
        release.resolve();
        const rest = await stream.readToEnd(4096);
        expect(JSON.parse(new TextDecoder().decode(rest))).toEqual({ op: MOVE_BUNDLE_OP, ok: true, head, ref: incomingCommitsRef("worker-1") });
      } finally { await bundle.cleanup(); }
    } finally {
      release.resolve();
      side.link.a.close(PEER_CLOSE.done, "done");
      await side.done;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("progress markers while the body arrives keep a slow push alive past the sender's 60 s wait", async () => {
    const link = createMemoryLink(ID_A, ID_B);
    const clock = createFakeClock();
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-bundle-link-")));
    try {
      // 4 KiB: the sender allows one marker per KiB received, and one more.
      await Bun.write(join(dir, "0"), "b".repeat(4096));
      const head = "d".repeat(40);
      let progress = 0;
      const pushed = requestMoveBundle(link.a, { op: MOVE_BUNDLE_OP, repo: "app", id: "worker-1", shared: "c".repeat(40), size: 4096, sha256: "0".repeat(64) },
        head, dir, "laptop-b", clock.setTimer, { onProgress: () => { progress++; } }).catch((err: Error) => err);
      // The far end has the request; its last window is still arriving: a marker every 30 s, 90 s in all.
      const far = await link.b.acceptBi();
      await far.readToEnd(8192);
      for (let n = 0; n < 3; n++) {
        const before = progress;
        await far.writeAll(Uint8Array.of(0x20));
        // Each marker is a progress report on the sending side, and starts its wait again.
        await waitFor(() => progress > before);
        clock.advance(30_000);
      }
      await far.writeAll(new TextEncoder().encode(`\n${JSON.stringify({ op: MOVE_BUNDLE_OP, ok: true, head, ref: incomingCommitsRef("worker-1") })}`));
      await far.finish();
      expect(await pushed).toEqual({ head, ref: incomingCommitsRef("worker-1") });
      // A success without the receipt newline, or for another head, is not one: after FIN its outcome is unknown.
      // So is an "update still running" reply without the receipt or without its reason.
      for (const [prefix, reply] of [["", { op: MOVE_BUNDLE_OP, ok: true, head, ref: incomingCommitsRef("worker-1") }],
        ["\n", { op: MOVE_BUNDLE_OP, ok: true, head: "f".repeat(40), ref: incomingCommitsRef("worker-1") }],
        ["", { op: MOVE_BUNDLE_OP, ok: false, unknown: true, reason: "still running" }],
        ["\n", { op: MOVE_BUNDLE_OP, ok: false, unknown: true }]] as const) {
        const again = requestMoveBundle(link.a, { op: MOVE_BUNDLE_OP, repo: "app", id: "worker-1", shared: "c".repeat(40), size: 4096, sha256: "0".repeat(64) },
          head, dir, "laptop-b", clock.setTimer).catch((err: Error) => err);
        const next = await link.b.acceptBi();
        await next.readToEnd(8192);
        await next.writeAll(new TextEncoder().encode(`${prefix}${JSON.stringify(reply)}`));
        await next.finish();
        expect(((await again) as Error).message).toBe("outcome unknown — check laptop-b");
      }
    } finally {
      link.a.close(PEER_CLOSE.done, "done");
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a receipt that began before this side sent its whole body and FIN is not a success, even if its end comes later", async () => {
    const link = createMemoryLink(ID_A, ID_B);
    const clock = createFakeClock();
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-bundle-link-")));
    // Every write after the frame header waits for the gate.
    const gate = Promise.withResolvers<void>();
    const open = link.a.openBi.bind(link.a);
    link.a.openBi = async () => {
      const stream = await open();
      let writes = 0;
      const write = stream.write.bind(stream);
      stream.write = async bytes => (++writes === 1 ? write(bytes) : gate.promise.then(() => write(bytes)));
      return stream;
    };
    try {
      await Bun.write(join(dir, "0"), "b".repeat(4096));
      const head = "d".repeat(40);
      let replied = 0;
      const pushed = requestMoveBundle(link.a, { op: MOVE_BUNDLE_OP, repo: "app", id: "worker-1", shared: "c".repeat(40), size: 4096, sha256: "0".repeat(64) },
        head, dir, "laptop-b", clock.setTimer, { onProgress: () => { replied++; } }).catch((err: Error) => err);
      const far = await link.b.acceptBi();
      await far.read(64);
      // The receipt and a success arrive while the body is still held back...
      const before = replied;
      await far.writeAll(new TextEncoder().encode(`\n${JSON.stringify({ op: MOVE_BUNDLE_OP, ok: true, head, ref: incomingCommitsRef("worker-1") })}`));
      await waitFor(() => replied > before);
      // ...and their end only after this side sent the body and FIN.
      gate.resolve();
      await far.readToEnd(8192);
      await far.finish();
      expect(((await pushed) as Error).message).toBe("outcome unknown — check laptop-b");
    } finally {
      gate.resolve();
      link.a.close(PEER_CLOSE.done, "done");
      await rm(dir, { recursive: true, force: true });
    }
  });

  test.each([["marker", false], ["receipt", false], ["marker", true]] as const)("a %s write that stalls ends the push after one wait, with nothing written behind it, and frees the slot (reset hangs: %p)", async (stalls, resetHangs) => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-bundle-link-")));
    const { source, target, main } = await machines(dir);
    // A commit of incompressible bytes, so the bundle is over a KiB and earns a marker.
    await git(source, "checkout", "-q", "agent/worker-1");
    await Bun.write(join(source, "noise.bin"), crypto.getRandomValues(new Uint8Array(8192)));
    await git(source, "add", "noise.bin");
    await commit(source, "noise");
    await git(source, "checkout", "-q", "main");
    const bundle = await bundleAgentCommits({ repo: "app", id: "worker-1", shared: main[1]! }, depsFor(source));
    const link = createMemoryLink(ID_A, ID_B);
    const clock = createFakeClock();
    const logs: string[] = [];
    const deps = depsFor(target);
    // The first write of the stalling kind never settles; any write after it is recorded.
    const behind: Uint8Array[] = [];
    let stalled = false;
    const stallsOn = stalls === "marker" ? 0x20 : 0x0a;
    const accept = link.b.acceptBi.bind(link.b);
    let wrapped = 0;
    link.b.acceptBi = async () => {
      const stream = await accept();
      if (++wrapped > 1) return stream;
      const write = stream.write.bind(stream);
      const writeAll = stream.writeAll.bind(stream);
      const hold = <T>(bytes: Uint8Array, real: () => Promise<T>): Promise<T> => {
        if (stalled) { behind.push(bytes); return real(); }
        if (bytes.length === 1 && bytes[0] === stallsOn) { stalled = true; return new Promise<T>(() => {}); }
        return real();
      };
      stream.write = async bytes => hold(bytes, () => write(bytes));
      stream.writeAll = async bytes => hold(bytes, () => writeAll(bytes));
      // A reset stuck behind the stalled write, as a native stream can leave it.
      if (resetHangs) stream.cancel = () => new Promise<void>(() => {});
      return stream;
    };
    // The wait for the stalled write is armed when the receipt step starts (or, for the receipt, when its write does).
    let armed = false;
    const done = serveTrustedConnection(link.b, {
      setTimer: clock.setTimer, now: clock.now, peerName: async () => "Alice",
      snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }),
      receiveMoveBundle: (header, body, options, stillPaired, bodyIn) => receiveMoveBundle(header, body, options, stillPaired, deps,
        () => { const receipt = bodyIn(); armed = true; return receipt; }),
      bundleAgentCommits: (request, signal) => bundleAgentCommits(request, deps, signal),
      log: line => logs.push(line),
    });
    try {
      const stream = await link.a.openBi();
      await stream.writeAll(encodeFrameHeader({ op: MOVE_BUNDLE_OP, repo: "app", id: "worker-1", shared: main[1]!, size: bundle.size, sha256: bundle.sha256 }));
      await stream.writeAll(new Uint8Array(await Bun.file(bundle.file!).arrayBuffer()));
      await stream.finish();
      await waitFor(() => armed && stalled);
      // Exactly one idle window: the push ends, with no second wait and nothing written behind the stalled write.
      clock.advance(60_000);
      if (resetHangs) {
        // The reset gets its grace, then the connection closes: no requester waits on that stream.
        await waitFor(() => { clock.advance(750); return link.b.closeInfo() !== null; });
        expect(link.a.closeInfo()).toMatchObject({ byPeer: true, code: PEER_CLOSE.error, reason: "move bundle reply stalled" });
      }
      await waitFor(() => logs.some(line => line.endsWith("failed: The reply stream stalled")));
      expect(behind).toEqual([]);
      expect((await run(["git", "-C", target, "rev-parse", "--verify", "--quiet", incomingCommitsRef("worker-1")])).exitCode).not.toBe(0);
      // The connection is gone with the stuck reset; otherwise the slot is free: a fetch is answered, not refused as busy.
      if (resetHangs) return;
      await expect(requestMoveBundleFetch(link.a, { repo: "app", id: "worker-2", shared: main[1]! }, async () => {}, "laptop-b", clock.setTimer))
        .rejects.toThrow(new PeerErrorReply("Agent not found: worker-2"));
    } finally {
      await bundle.cleanup();
      link.a.close(PEER_CLOSE.done, "done");
      await done;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a push receiver writes a progress marker per KiB at most every 10 s while a slow body arrives", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-bundle-link-")));
    const { target, main } = await machines(dir);
    const side = serve(target);
    try {
      const stream = await side.link.a.openBi();
      await stream.writeAll(encodeFrameHeader({ op: MOVE_BUNDLE_OP, repo: "app", id: "worker-1", shared: main[1]!, size: 6144, sha256: "0".repeat(64) }));
      await stream.writeAll(new Uint8Array(2048));
      expect([...await stream.read(1)]).toEqual([0x20]);
      // Within 10 s of the first, more bytes bring no marker; after it, they do.
      await stream.writeAll(new Uint8Array(2048));
      await waitFor(() => side.received.bytes >= 4096);
      side.clock.advance(10_000);
      await stream.writeAll(new Uint8Array(2048));
      expect([...await stream.read(1)]).toEqual([0x20]);
      await stream.finish();
      // Two markers in all, then the refusal whole: the body was not a bundle.
      const rest = new TextDecoder().decode(await stream.readToEnd(4096));
      expect(rest.startsWith("{")).toBe(true);
      expect(JSON.parse(rest)).toEqual({ op: "error", reason: "The bundle arrived damaged (SHA-256 mismatch)" });
    } finally {
      side.link.a.close(PEER_CLOSE.done, "done");
      await side.done;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a push whose head does not follow from the commit the receiver named is refused, the ref unchanged", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-bundle-link-")));
    const { source, target, main } = await machines(dir);
    const side = serve(target);
    try {
      const bundle = await bundleAgentCommits({ repo: "app", id: "worker-1", shared: main[1]! }, depsFor(source));
      // A commit the receiver does not have, and one it has off the agent's history (a branch of its own).
      await git(target, "checkout", "-q", "-b", "side", main[1]!);
      await commit(target, "side");
      const divergent = await git(target, "rev-parse", "HEAD");
      await git(target, "checkout", "-q", "main");
      try {
        for (const elsewhere of ["e".repeat(40), divergent]) {
          await expect(requestMoveBundle(side.link.a, { op: MOVE_BUNDLE_OP, repo: "app", id: "worker-1", shared: elsewhere, size: bundle.size, sha256: bundle.sha256! },
            bundle.head, bundle.dir, "laptop-b", side.clock.setTimer)).rejects.toThrow(new PeerErrorReply(`The commits of worker-1 do not follow from ${elsewhere.slice(0, 10)}`));
        }
      } finally { await bundle.cleanup(); }
      expect((await run(["git", "-C", target, "rev-parse", "--verify", "--quiet", incomingCommitsRef("worker-1")])).exitCode).not.toBe(0);
      // An agent whose record cannot be read is not bundled: nothing says which CLI it runs.
      const placeholder: MoveBundleDeps = { ...depsFor(source), resolveAgent: async id => ({ agent: { id, meta: {}, metadataError: "spawning" } as unknown as Agent }) };
      await expect(bundleAgentCommits({ repo: "app", id: "worker-1", shared: main[1]! }, placeholder)).rejects.toThrow("The metadata of worker-1 could not be read");
    } finally {
      side.link.a.close(PEER_CLOSE.done, "done");
      await side.done;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a pushed bundle that arrives damaged is refused and fetches nothing", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-bundle-link-")));
    const { source, target, main } = await machines(dir);
    const side = serve(target);
    try {
      const bundle = await bundleAgentCommits({ repo: "app", id: "worker-1", shared: main[1]! }, depsFor(source));
      try {
        await expect(requestMoveBundle(side.link.a, { op: MOVE_BUNDLE_OP, repo: "app", id: "worker-1", shared: main[1]!, size: bundle.size, sha256: "0".repeat(64) },
          bundle.head, bundle.dir, "laptop-b", side.clock.setTimer)).rejects.toThrow(new PeerErrorReply("The bundle arrived damaged (SHA-256 mismatch)"));
      } finally { await bundle.cleanup(); }
      expect((await run(["git", "-C", target, "rev-parse", "--verify", "--quiet", incomingCommitsRef("worker-1")])).exitCode).not.toBe(0);
      expect(side.logs.some(line => line.startsWith("peer link: move-bundle from"))).toBe(true);
    } finally {
      side.link.a.close(PEER_CLOSE.done, "done");
      await side.done;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a fetched bundle streams back, and the pulling machine fetches it into its hidden ref", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-bundle-link-")));
    const { source, target, main, head } = await machines(dir);
    // B has the agent this time; A pulls into its copy behind.
    const side = serve(source);
    try {
      const carried = await pullAgentBundle("app", "worker-1", main[1]!, depsFor(target),
        sink => requestMoveBundleFetch(side.link.a, { repo: "app", id: "worker-1", shared: main[1]! }, sink, "laptop-b", side.clock.setTimer));
      expect(carried).toEqual({ head, ref: incomingCommitsRef("worker-1") });
      expect(await git(target, "rev-parse", incomingCommitsRef("worker-1"))).toBe(head);
      // From the agent's own head there is nothing to carry.
      const none = await requestMoveBundleFetch(side.link.a, { repo: "app", id: "worker-1", shared: head }, async () => {
        throw new Error("no body expected");
      }, "laptop-b", side.clock.setTimer);
      expect(none).toEqual({ head, size: 0 });
      // An agent it does not have is refused before any body.
      await expect(requestMoveBundleFetch(side.link.a, { repo: "app", id: "worker-2", shared: main[1]! }, async () => {}, "laptop-b", side.clock.setTimer))
        .rejects.toThrow(new PeerErrorReply("Agent not found: worker-2"));
      // "Nothing to carry" is believed only for a head already here, in the shared commit's history.
      const unknown = "c".repeat(40);
      await expect(pullAgentBundle("app", "worker-1", main[1]!, depsFor(target), async () => ({ head: unknown, size: 0 })))
        .rejects.toThrow(`The commits of worker-1 are not all here (head ${unknown.slice(0, 10)})`);
    } finally {
      side.link.a.close(PEER_CLOSE.done, "done");
      await side.done;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a machine whose ib has no move bundles is named as such, in both directions", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-bundle-link-")));
    const { source, main } = await machines(dir);
    try {
      const link = createMemoryLink(ID_A, ID_B);
      const clock = createFakeClock();
      const bundle = await bundleAgentCommits({ repo: "app", id: "worker-1", shared: main[1]! }, depsFor(source));
      try {
        const pushed = requestMoveBundle(link.a, { op: MOVE_BUNDLE_OP, repo: "app", id: "worker-1", shared: main[1]!, size: bundle.size, sha256: "0".repeat(64) },
          bundle.head, bundle.dir, "laptop-b", clock.setTimer).catch((err: Error) => err);
        const far = await link.b.acceptBi();
        await far.writeAll(new TextEncoder().encode(JSON.stringify({ op: "error", reason: "Malformed frame header" })));
        await far.finish();
        expect(await pushed).toEqual(new PeerErrorReply("laptop-b runs an ib without move bundles; update ib there"));
        const fetched = requestMoveBundleFetch(link.a, { repo: "app", id: "worker-1", shared: main[1]! }, async () => {}, "laptop-b", clock.setTimer)
          .catch((err: Error) => err);
        const farFetch = await link.b.acceptBi();
        await farFetch.readToEnd(4096);
        await farFetch.writeAll(new TextEncoder().encode(JSON.stringify({ op: "error", reason: 'unknown op "move-bundle-fetch"' })));
        await farFetch.finish();
        expect(await fetched).toEqual(new PeerErrorReply("laptop-b runs an ib without move bundles; update ib there"));
      } finally { await bundle.cleanup(); }
      link.a.close(PEER_CLOSE.done, "done");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("a bundle that takes longer than the phase deadline is refused, and the slot is free for the next", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-bundle-link-")));
    const { source, main, head } = await machines(dir);
    const link = createMemoryLink(ID_A, ID_B);
    const clock = createFakeClock();
    let hang = true;
    const started = Promise.withResolvers<void>();
    // The first `git bundle create` runs until it is stopped, as a slow pack or a requester that is gone would leave it.
    const slow: RunCommand = async (cmd, signal) => {
      if (hang && cmd.includes("bundle") && cmd.includes("create")) {
        hang = false;
        started.resolve();
        await new Promise<void>(resolve => signal?.addEventListener("abort", () => resolve(), { once: true }));
        return { stdout: "", stderr: "killed", exitCode: 137 };
      }
      return run(cmd, signal);
    };
    const deps = { ...depsFor(source), run: slow };
    const done = serveTrustedConnection(link.b, {
      setTimer: clock.setTimer, now: clock.now, peerName: async () => "Alice",
      snapshot: () => ({ coordinator: null, repos: [], agents: [], questions: [] }),
      bundleAgentCommits: (request, signal) => bundleAgentCommits(request, deps, signal, clock.setTimer),
      log: () => {},
    });
    try {
      const request = { repo: "app", id: "worker-1", shared: main[1]! };
      const first = requestMoveBundleFetch(link.a, request, async () => {}, "laptop-b", clock.setTimer).catch((err: Error) => err);
      await started.promise;
      clock.advance(MOVE_BUNDLE_PHASE_DEADLINE_MS);
      expect(await first).toEqual(new PeerErrorReply(`Bundling the commits of worker-1 took longer than ${MOVE_BUNDLE_PHASE_DEADLINE_MS / 1000} s`));
      let bytes = 0;
      const second = await requestMoveBundleFetch(link.a, request, async chunk => { bytes += chunk.length; }, "laptop-b", clock.setTimer);
      expect(second.head).toBe(head);
      expect(bytes).toBe(second.size);
    } finally {
      link.a.close(PEER_CLOSE.done, "done");
      await done;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("each of the store's phases gets the sender's whole wait: together they can take longer than it", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-bundle-link-")));
    const { source, target, main } = await machines(dir);
    const storeGate = Promise.withResolvers<void>();
    const updateGate = Promise.withResolvers<void>();
    let storing = false;
    let updating = false;
    const slow: RunCommand = async (cmd, signal) => {
      if (cmd.includes("unbundle")) { storing = true; await storeGate.promise; }
      if (cmd.includes("update-ref")) { updating = true; await updateGate.promise; }
      return run(cmd, signal);
    };
    const side = serve(target, { ...depsFor(target), run: slow });
    try {
      const bundle = await bundleAgentCommits({ repo: "app", id: "worker-1", shared: main[1]! }, depsFor(source));
      try {
        let progress = 0;
        const pushed = requestMoveBundle(side.link.a, { op: MOVE_BUNDLE_OP, repo: "app", id: "worker-1", shared: main[1]!, size: bundle.size, sha256: bundle.sha256! },
          bundle.head, bundle.dir, "laptop-b", side.clock.setTimer, { onProgress: () => { progress++; } }).catch((err: Error) => err);
        // A 35 s store, then a 30 s ref update: 65 s after the receipt, each phase within its 45 s.
        await waitFor(() => storing);
        side.clock.advance(35_000);
        const before = progress;
        storeGate.resolve();
        await waitFor(() => updating && progress > before);
        side.clock.advance(30_000);
        // Past the first wait's end and, once a timed-out exchange has armed it, the teardown
        // grace after it, the update still held: only a renewed wait keeps the exchange alive.
        for (let n = 0; n < 3; n++) {
          await Bun.sleep(10);
          side.clock.advance(1_000);
        }
        await Bun.sleep(20);
        updateGate.resolve();
        expect(await pushed).toEqual({ head: bundle.head, ref: incomingCommitsRef("worker-1") });
      } finally { await bundle.cleanup(); }
    } finally {
      storeGate.resolve();
      updateGate.resolve();
      side.link.a.close(PEER_CLOSE.done, "done");
      await side.done;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a ref update that does not finish by the deadline frees the slot and says the ref may still change", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-bundle-link-")));
    const { source, target, main, head } = await machines(dir);
    // A hook in the repo's config that hangs: the update waits until released.
    const release = Promise.withResolvers<void>();
    let updating = false;
    const hung: RunCommand = async (cmd, signal) => {
      if (cmd.includes("update-ref")) { updating = true; await release.promise; }
      return run(cmd, signal);
    };
    const side = serve(target, { ...depsFor(target), run: hung });
    try {
      const bundle = await bundleAgentCommits({ repo: "app", id: "worker-1", shared: main[1]! }, depsFor(source));
      try {
        const pushed = requestMoveBundle(side.link.a, { op: MOVE_BUNDLE_OP, repo: "app", id: "worker-1", shared: main[1]!, size: bundle.size, sha256: bundle.sha256! },
          bundle.head, bundle.dir, "laptop-b", side.clock.setTimer).catch((err: Error) => err);
        await waitFor(() => updating);
        side.clock.advance(MOVE_BUNDLE_PHASE_DEADLINE_MS);
        // Not a refusal: an unknown outcome, with the receiver's word for why.
        expect(((await pushed) as Error).message).toBe(
          `outcome unknown — check laptop-b: its update of ${incomingCommitsRef("worker-1")} had not finished; it may still land`);
      } finally { await bundle.cleanup(); }
      // The receiver's slot is free while git still runs: a fetch is answered, not refused as busy.
      await expect(requestMoveBundleFetch(side.link.a, { repo: "app", id: "worker-2", shared: main[1]! }, async () => {}, "laptop-b", side.clock.setTimer))
        .rejects.toThrow(new PeerErrorReply("Agent not found: worker-2"));
      // Not stopped: once the hook lets it, the update lands.
      release.resolve();
      await waitFor(async () => (await run(["git", "-C", target, "rev-parse", "--verify", "--quiet", incomingCommitsRef("worker-1")])).stdout.trim() === head);
    } finally {
      release.resolve();
      side.link.a.close(PEER_CLOSE.done, "done");
      await side.done;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a pull whose wait for the ref update ends on a disconnect says the ref may still land", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-bundle-link-")));
    const { source, target, main, head } = await machines(dir);
    const release = Promise.withResolvers<void>();
    let updating = false;
    const hung: RunCommand = async (cmd, signal) => {
      if (cmd.includes("update-ref")) { updating = true; await release.promise; }
      return run(cmd, signal);
    };
    try {
      const bundle = await bundleAgentCommits({ repo: "app", id: "worker-1", shared: main[1]! }, depsFor(source));
      const body = new Uint8Array(await Bun.file(bundle.file!).arrayBuffer());
      await bundle.cleanup();
      const disconnect = new AbortController();
      const pulled = pullAgentBundle("app", "worker-1", main[1]!, { ...depsFor(target), run: hung }, async sink => {
        await sink(body);
        return { head, size: body.length };
      }, { signal: disconnect.signal }).catch((err: Error) => err);
      await waitFor(() => updating);
      disconnect.abort(new Error("laptop-b is disconnected"));
      expect(((await pulled) as Error).message)
        .toBe(`The update of ${incomingCommitsRef("worker-1")} had not finished when the carry stopped (laptop-b is disconnected); it may still land`);
      release.resolve();
      await waitFor(async () => (await run(["git", "-C", target, "rev-parse", "--verify", "--quiet", incomingCommitsRef("worker-1")])).stdout.trim() === head);
    } finally {
      release.resolve();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("importing checks the bundle against the repo it lands in", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "ib-move-bundle-link-")));
    const { source, target, main } = await machines(dir);
    try {
      // From main 2, which the target lacks: the bundle's start is not there.
      const bundle = await bundleAgentCommits({ repo: "app", id: "worker-1", shared: main[2]! }, depsFor(source));
      try {
        await expect(importAgentBundle(run, target, "worker-1", bundle.file!)).rejects.toThrow("This repo cannot take the bundle: it lacks the commits the bundle starts from, or the bundle is malformed");
      } finally { await bundle.cleanup(); }
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
