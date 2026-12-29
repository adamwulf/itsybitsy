/**
 * The trusted link's protocol (src/peers/peer-link.ts) over the in-memory
 * link: no addon, no network. The real-endpoint version of the main cases is
 * peer-link-real.test.ts.
 */

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setUserHome, resetUserHome } from "../home";
import { acceptRemoteLifecycle } from "./remote-lifecycle";
import { lifecycleFixture } from "./test-remote-lifecycle";
import { acceptRemoteAgent, type RemoteSpawnDeps } from "./new-agent";
import { listSpawnableTypeNamesSync } from "../agent-types";
import { readRepoAgents, type Agent, type PendingQuestion } from "../agents";
import { logAgent } from "../agent-lifecycle";
import { SYSTEM_COORDINATOR_TYPE } from "../coordinator-type-names";
import { captureAgentPane, readAgentPromptText } from "./agent-pane";
import { spawnCtx as paneCapture } from "../tmux-poller";
import { makeAgent, makeSpawnResult, waitFor } from "../test-utils";
import { irohAddonLoaderCtx } from "./iroh";
import {
  PEER_CLOSE,
  PEER_MAX_REPLY_BYTES,
  NEW_AGENT_MAX_REQUEST_BYTES,
  requestNewAgent,
  requestPane,
  requestAgentPrompt,
  requestLifecycle,
  requestAcknowledge,
  requestPermissions,
  requestPublishAgentTypes,
  PEER_MAX_REQUEST_BYTES,
  PEER_REQUEST_TIMEOUT_MS,
  PeerErrorReply,
  PeerProtocolError,
  decodeAgentsReply,
  encodeAgentsReply,
  requestAgents,
  serveTrustedConnection,
  formatLinkUptime,
  REMOTE_SUMMARY_MAX_CHARS,
  summaryExcerpt,
  toRemoteAgents,
  peerSnapshot,
  type PeerPane,
  type PeerSnapshot,
  type PeerResponderDeps,
  type RemoteAgent,
} from "./peer-link";
import { createFakeClock, createMemoryLink, type MemoryConnection, type MemoryStream } from "./test-pair-transport";
import { visibleWidth } from "@mariozechner/pi-tui";
import { KERNEL_SANDBOX_STATES } from "../agent-cli";
import { AGENT_TYPE_PUBLISH_ACK_TIMEOUT_MS, AGENT_TYPE_PUBLISH_MAX_BYTES, AGENT_TYPE_PUBLISH_OP, AgentTypePublishUnconfirmed, encodeAgentTypePublish } from "./agent-type-publish";
import type { AgentTypePublishSnapshot } from "./agent-type-files";
import { decodeFrameHeader, encodeFrameHeader, readHeaderBytes } from "./send-frame";
import { CHUNK_BYTES, IDLE_TIMEOUT_MS } from "./transfer-limits";
import { TransferActivity } from "./transfer-activity";

const ID_A = "a1".repeat(32);
const ID_B = "b2".repeat(32);
const ALLOWED_KEYS = ["agentType", "createdEpoch", "icon", "id", "manager", "model", "nickname", "repoName", "repoPath", "repoRegistryName", "sandbox", "state", "summary"];

beforeEach(() => {
  irohAddonLoaderCtx.set(async () => {
    throw new Error("a peer-link test loaded the iroh addon");
  });
});
afterEach(() => irohAddonLoaderCtx.reset());

/** An agent with every field the reply must leave out set to something recognizable. */
function fullAgent(id: string, extra: Partial<Agent["meta"]> = {}): Agent {
  const agent = makeAgent({ id, repoName: "app", repoRegistryName: "app", repoPath: "/repos/app", state: "running" });
  Object.assign(agent.meta, {
    prompt: "SECRET PROMPT",
    summary: "Builds the app",
    session_id: "secret-session",
    tmux_session: "secret-tmux",
    claude_pid: "4242",
    agentType: "worker",
    manager: "agent-mgr",
    nickname: "builder",
    ...extra,
  });
  return agent;
}

const encode = (value: unknown) => new TextEncoder().encode(typeof value === "string" ? value : JSON.stringify(value));

/** B serves the trusted ALPN on its end of a memory link; returns A's end and B's counters. */
function serve(options: { lifecycle?: PeerResponderDeps["lifecycle"]; acknowledgeQuestion?: PeerResponderDeps["acknowledgeQuestion"]; permissions?: PeerResponderDeps["permissions"]; readerId?: string; captureAgent?: PeerResponderDeps["captureAgent"]; captureCoordinator?: PeerResponderDeps["captureCoordinator"]; readPrompt?: PeerResponderDeps["readPrompt"]; paneReaders?: Set<string>; peers?: Set<string>; snapshot?: () => PeerSnapshot; startAgent?: PeerResponderDeps["startAgent"]; captureDiff?: PeerResponderDeps["captureDiff"]; lookup?: (check: number) => Promise<string | null>; replaceAgentTypePublishSnapshot?: PeerResponderDeps["replaceAgentTypePublishSnapshot"] } = {}) {
  const readerId = options.readerId ?? ID_A;
  const link = createMemoryLink(readerId, ID_B);
  const peers = options.peers ?? new Set([readerId]);
  const logs: string[] = [];
  let snapshots = 0;
  let checks = 0;
  const clock = createFakeClock();
  const done = serveTrustedConnection(link.b, {
    setTimer: clock.setTimer,
    now: clock.now,
    transfers: new TransferActivity({ now: clock.now, log: line => logs.push(line) }),
    startAgent: options.startAgent,
    lifecycle: options.lifecycle,
    acknowledgeQuestion: options.acknowledgeQuestion,
    permissions: options.permissions,
    replaceAgentTypePublishSnapshot: options.replaceAgentTypePublishSnapshot,
    captureCoordinator: options.captureCoordinator,
    captureAgent: options.captureAgent,
    captureDiff: options.captureDiff,
    readPrompt: options.readPrompt,
    paneReaders: options.paneReaders ?? new Set(),
    // `lookup` replaces the allowlist, by the 1-based number of the check.
    peerName: async (id) => {
      checks++;
      if (options.lookup) return options.lookup(checks);
      return peers.has(id) ? "Alice" : null;
    },
    snapshot: () => {
      snapshots++;
      return options.snapshot ? options.snapshot() : { coordinator: null, repos: [], agents: [], questions: [] };
    },
    log: (line) => logs.push(line),
  });
  return {
    clock,
    a: link.a,
    b: link.b,
    peers,
    logs,
    done,
    snapshots: () => snapshots,
    checks: () => checks,
  };
}

/** Send raw bytes as one request on A's end; the reply bytes, or the error. */
async function rawRequest(conn: MemoryConnection, bytes: Uint8Array): Promise<Uint8Array | Error> {
  try {
    const stream = await conn.openBi();
    await stream.writeAll(bytes);
    await stream.finish();
    return await stream.readToEnd(PEER_MAX_REPLY_BYTES);
  } catch (err) {
    return err as Error;
  }
}

const decodeText = (bytes: Uint8Array | Error) => JSON.parse(new TextDecoder().decode(bytes as Uint8Array));

describe("agent type publish protocol", () => {
  const empty = { files: [], ssh: null };

  test("awaits replacement before acknowledging explicit SSH deletion and refuses overlapping publishes", async () => {
    const saved = Promise.withResolvers<string>();
    const replace = mock(() => saved.promise);
    const host = serve({ replaceAgentTypePublishSnapshot: replace });
    try {
      let answered = false;
      const publishing = requestPublishAgentTypes(host.a, encodeAgentTypePublish(empty), "Desk", host.clock.setTimer)
        .then(() => { answered = true; });
      await waitFor(() => replace.mock.calls.length === 1);
      expect(replace).toHaveBeenCalledWith(empty, expect.any(Function));
      expect(answered).toBe(false);
      await expect(requestPublishAgentTypes(host.a, encodeAgentTypePublish(empty), "Desk", host.clock.setTimer))
        .rejects.toThrow("busy, try again");
      expect(await requestAgents(host.a, host.clock.setTimer)).toEqual({ coordinator: null, repos: [], agents: [], questions: [] });
      expect(replace).toHaveBeenCalledTimes(1);
      saved.resolve("backup");
      await publishing;
      expect(host.logs).toContain("peer link: Alice published 0 agent type files; SSH config cleared; backup: backup");
    } finally {
      host.a.close(PEER_CLOSE.done, "done");
      await host.done;
    }
  });

  test("refuses oversized, incomplete, invalid and trailing payloads without reaching replacement", async () => {
    const replace = mock(async () => "backup");
    const host = serve({ replaceAgentTypePublishSnapshot: replace });
    const frame = (size: number, body = new Uint8Array()) => Buffer.concat([encodeFrameHeader({ op: AGENT_TYPE_PUBLISH_OP, size }), body]);
    const valid = encode(empty);
    const invalidUtf8 = valid.slice();
    invalidUtf8[invalidUtf8.length - 1] = 0xff;
    const invalidFiles = encode({ ...empty, files: [{ name: "../worker.md", content: "bad" }] });
    const invalidSsh = encode({ ...empty, ssh: {
      mode: 0o700, entries: [{ kind: "file", path: "../git-ssh", mode: 0o700, content: "YQ==" }],
    } });
    const filesOnly = encode({ files: [{ name: "worker.md", content: "Keep current files" }] });
    try {
      for (const bytes of [
        frame(AGENT_TYPE_PUBLISH_MAX_BYTES + 1),
        frame(valid.length - 1),
        frame(valid.length + 1, valid),
        frame(valid.length, Buffer.concat([valid, Buffer.from("!")])),
        frame(invalidUtf8.length, invalidUtf8),
        frame(invalidFiles.length, invalidFiles),
        frame(invalidSsh.length, invalidSsh),
        frame(filesOnly.length, filesOnly),
      ]) expect(decodeText(await rawRequest(host.a, bytes))).toEqual({ op: "error", reason: expect.any(String) });
      expect(replace).not.toHaveBeenCalled();
      expect(await requestAgents(host.a, host.clock.setTimer)).toEqual({ coordinator: null, repos: [], agents: [], questions: [] });
    } finally {
      host.a.close(PEER_CLOSE.done, "done");
      await host.done;
    }
  });

  test("transfers maximum-size escaped Markdown and base64 SSH file bodies together", async () => {
    const content = "\0".repeat(256 * 1024);
    const binary = Buffer.alloc(256 * 1024, 0xff).toString("base64");
    const snapshot: AgentTypePublishSnapshot = {
      files: Array.from({ length: 4 }, (_, index) => ({ name: `type-${index}.md`, content })),
      ssh: {
        mode: 0o700,
        entries: Array.from({ length: 4 }, (_, index) => ({
          kind: "file", path: `file-${index}`, mode: 0o600, content: binary,
        })),
      },
    };
    const replace = mock(async () => "backup");
    const host = serve({ replaceAgentTypePublishSnapshot: replace });
    try {
      const request = encodeAgentTypePublish(snapshot);
      await requestPublishAgentTypes(host.a, request, "Desk", host.clock.setTimer);
      expect(replace).toHaveBeenCalledWith(snapshot, expect.any(Function));
    } finally {
      host.a.close(PEER_CLOSE.done, "done");
      await host.done;
    }
  });

  test("cuts off a stalled inbound body before replacement on the idle deadline", async () => {
    const replace = mock(async () => "backup");
    const host = serve({ replaceAgentTypePublishSnapshot: replace });
    try {
      const stream = await host.a.openBi();
      await stream.writeAll(encodeAgentTypePublish(empty)[0]);
      await waitFor(() => host.logs.some(line => line.includes(`transfer started: ${AGENT_TYPE_PUBLISH_OP}`)));
      host.clock.advance(IDLE_TIMEOUT_MS);
      expect(decodeText(await stream.readToEnd(PEER_MAX_REPLY_BYTES))).toEqual({ op: "error", reason: `No progress for ${IDLE_TIMEOUT_MS} ms` });
      expect(replace).not.toHaveBeenCalled();
    } finally {
      host.a.close(PEER_CLOSE.done, "done");
      await host.done;
    }
  });

  test("keeps an active body over multiple idle windows and starts the ACK deadline after receipt", async () => {
    const saved = Promise.withResolvers<string>();
    const replace = mock(() => saved.promise);
    const host = serve({ replaceAgentTypePublishSnapshot: replace });
    const open = host.a.openBi.bind(host.a);
    const content = "a".repeat(3 * CHUNK_BYTES);
    const request = encodeAgentTypePublish({ ...empty, files: [{ name: "worker.md", content }] });
    const pauses = Array.from({ length: 4 }, () => Promise.withResolvers<void>());
    let openingWrites = 0;
    const mockOpen = spyOn(host.a, "openBi").mockImplementation(async () => {
      const stream = await open();
      const write = stream.write.bind(stream);
      stream.write = async bytes => {
        const index = openingWrites++;
        if (index > 0) await pauses[index - 1]!.promise;
        return write(bytes);
      };
      return stream;
    });
    const onProgress = mock((_bytes: number) => {});
    try {
      const received = requestPublishAgentTypes(host.a, request, "Desk", host.clock.setTimer, onProgress).catch(error => error);
      for (const [index, pause] of pauses.entries()) {
        await waitFor(() => openingWrites === index + 2);
        host.clock.advance(Math.floor(IDLE_TIMEOUT_MS * 0.75));
        pause.resolve();
      }
      await waitFor(() => replace.mock.calls.length === 1 && host.clock.pending() === 2);
      expect(onProgress).toHaveBeenCalledWith(request[1].length);
      expect(host.a.closeInfo()).toBeNull();
      host.clock.advance(AGENT_TYPE_PUBLISH_ACK_TIMEOUT_MS);
      await Bun.sleep(0);
      host.clock.advance(750);
      expect(await received).toBeInstanceOf(AgentTypePublishUnconfirmed);
    } finally {
      saved.resolve("backup");
      mockOpen.mockRestore();
      host.a.close(PEER_CLOSE.done, "done");
      await host.done;
    }
  });

  test("keeps waiting when local FIN precedes more than one idle window of remote ingress", async () => {
    const replace = mock(async () => "backup");
    const host = serve({ replaceAgentTypePublishSnapshot: replace });
    const files = [{ name: "worker.md", content: "a".repeat(2 * CHUNK_BYTES) }];
    const snapshot = { files, ssh: { mode: 0o700, entries: [] } };
    const localFin = Promise.withResolvers<void>();
    const pauses = Array.from({ length: 3 }, () => Promise.withResolvers<void>());
    let pendingBodyReads = 0;
    const open = host.a.openBi.bind(host.a);
    const accept = host.b.acceptBi.bind(host.b);
    const mockOpen = spyOn(host.a, "openBi").mockImplementation(async () => {
      const stream = await open();
      const finish = stream.finish.bind(stream);
      stream.finish = async () => {
        await finish();
        localFin.resolve();
      };
      return stream;
    });
    const mockAccept = spyOn(host.b, "acceptBi").mockImplementation(async () => {
      const stream = await accept();
      const read = stream.read.bind(stream);
      let reads = 0;
      stream.read = async limit => {
        // The first three reads consume the frame prefix and header.
        const pause = pauses[reads++ - 3];
        if (pause) {
          pendingBodyReads++;
          await pause.promise;
        }
        return read(limit);
      };
      return stream;
    });
    const progress = mock((_bytes: number) => {});
    try {
      const result = requestPublishAgentTypes(host.a, encodeAgentTypePublish(snapshot), "Desk", host.clock.setTimer, progress).catch(error => error);
      await localFin.promise;
      for (const [index, pause] of pauses.entries()) {
        await waitFor(() => pendingBodyReads === index + 1);
        const reports = progress.mock.calls.length;
        host.clock.advance(25_000);
        expect(replace).not.toHaveBeenCalled();
        pause.resolve();
        await waitFor(() => progress.mock.calls.length > reports);
      }
      expect(await result).toBeUndefined();
      expect(replace).toHaveBeenCalledWith(snapshot, expect.any(Function));
    } finally {
      for (const pause of pauses) pause.resolve();
      mockOpen.mockRestore();
      mockAccept.mockRestore();
      host.a.close(PEER_CLOSE.done, "done");
      await host.done;
    }
  });

  test("rechecks pairing after receiving the snapshot and refuses a removed peer", async () => {
    const replace = mock(async () => "backup");
    const host = serve({ replaceAgentTypePublishSnapshot: replace, lookup: async check => check < 3 ? "Alice" : null });
    try {
      await expect(requestPublishAgentTypes(host.a, encodeAgentTypePublish(empty), "Desk", host.clock.setTimer)).rejects.toThrow();
      expect(host.checks()).toBe(3);
      expect(replace).not.toHaveBeenCalled();
      expect(host.a.closeInfo()).toEqual({ byPeer: true, code: PEER_CLOSE.notPeer, reason: "not a peer" });
    } finally {
      host.a.close(PEER_CLOSE.done, "done");
      await host.done;
    }
  });

  test("reports an unknown outcome when the reply is lost after replacement", async () => {
    const replace = mock(async () => { host.b.close(PEER_CLOSE.done, "reply lost"); return "backup"; });
    const host = serve({ replaceAgentTypePublishSnapshot: replace });
    try {
      await expect(requestPublishAgentTypes(host.a, encodeAgentTypePublish(empty), "Desk", host.clock.setTimer))
        .rejects.toThrow("outcome unknown — check Desk");
      expect(replace).toHaveBeenCalledWith(empty, expect.any(Function));
    } finally {
      host.a.close(PEER_CLOSE.done, "done");
      await host.done;
    }
  });

  for (const interruptedBy of ["unpairing", "disconnect"] as const) {
    test(`checks ${interruptedBy} again while the staged replacement waits to commit`, async () => {
      const staged = Promise.withResolvers<void>();
      const commit = Promise.withResolvers<void>();
      const done = Promise.withResolvers<void>();
      let installed = false;
      const host = serve({ replaceAgentTypePublishSnapshot: async (_snapshot, beforeCommit) => {
        staged.resolve();
        await commit.promise;
        try {
          await beforeCommit();
          installed = true;
          return "backup";
        } finally { done.resolve(); }
      } });
      try {
        const result = requestPublishAgentTypes(host.a, encodeAgentTypePublish(empty), "Desk", host.clock.setTimer).catch(error => error);
        await staged.promise;
        if (interruptedBy === "unpairing") host.peers.clear();
        else host.a.close(PEER_CLOSE.done, "disconnect before commit");
        commit.resolve();
        await done.promise;
        expect(installed).toBe(false);
        if (interruptedBy === "unpairing") expect(await result).toEqual(new PeerErrorReply("Machine is no longer paired"));
        else expect(await result).toBeInstanceOf(AgentTypePublishUnconfirmed);
      } finally {
        host.a.close(PEER_CLOSE.done, "done");
        await host.done;
      }
    });
  }

  test("reports an older receiver's early framed refusal as unsupported", async () => {
    const { a, b } = createMemoryLink(ID_A, ID_B);
    const olderReceiver = (async () => {
      const stream = await b.acceptBi();
      expect(await decodeFrameHeader(stream, await readHeaderBytes(stream, 4, {}), {})).toMatchObject({ op: "publish-agent-types-and-ssh" });
      await stream.stopReceiving();
      await stream.writeAll(encode({ op: "error", reason: "Malformed frame header" }));
      await stream.finish();
    })();
    try {
      const request = encodeAgentTypePublish({ ...empty, files: [{ name: "worker.md", content: "\t".repeat(140_000) }] });
      expect(request[1]!.length).toBeGreaterThan(NEW_AGENT_MAX_REQUEST_BYTES);
      await expect(requestPublishAgentTypes(a, request, "Desk", createFakeClock().setTimer))
        .rejects.toThrow("Peer does not support publishing agent types and SSH files");
      await olderReceiver;
      expect(a.closeInfo()).toBeNull();
    } finally { a.close(PEER_CLOSE.done, "done"); }
  });

  test("refuses a Markdown-only publish from an older sender without reaching replacement", async () => {
    const replace = mock(async () => "backup");
    const host = serve({ replaceAgentTypePublishSnapshot: replace });
    try {
      const body = encode([{ name: "worker.md", content: "Old protocol" }]);
      const request = Buffer.concat([encodeFrameHeader({ op: "publish-agent-types", size: body.length }), body]);
      expect(decodeText(await rawRequest(host.a, request))).toEqual({ op: "error", reason: "Malformed frame header" });
      expect(replace).not.toHaveBeenCalled();
      expect(host.a.closeInfo()).toBeNull();
    } finally {
      host.a.close(PEER_CLOSE.done, "done");
      await host.done;
    }
  });
});

describe("toRemoteAgents", () => {
  test("the agents reply omits broken records and local placeholders, including on a cached refresh", async () => {
    const repo = await mkdtemp(join(tmpdir(), "ib-peer-agents-"));
    const agentsDir = join(repo, ".itsybitsy", "agents");
    try {
      for (const [id, overrides] of [
        ["active", {}], ["starting", { claude_pid: "" }], ["bad-pid", { claude_pid: 42 }],
        ["bad-worktree", { worktree: null }], ["wrong-dir", { id: "wrong-id" }],
      ] as const) {
        await Bun.write(join(agentsDir, id, "meta.json"), JSON.stringify({ id, worktree: true, claude_pid: "42", ...overrides }));
      }
      await Bun.write(join(agentsDir, "broken", "meta.json"), "{");
      await mkdir(join(agentsDir, "unreadable", "meta.json"), { recursive: true });
      const placeholder = join(agentsDir, "placeholder");
      await mkdir(placeholder);
      await logAgent(placeholder, "[spawn] start id=placeholder");
      for (let refresh = 0; refresh < 2; refresh++) {
        const { agents } = await readRepoAgents(repo, "app", false);
        expect(agents.find(a => a.id === "placeholder")?.state).toBe("creating");
        const reply = decodeAgentsReply(encodeAgentsReply(peerSnapshot([], agents, [], undefined, new Map())));
        expect(reply.agents.map(a => a.id).sort()).toEqual(["active", "starting"]);
      }
      if (process.getuid?.() !== 0) {
        await chmod(join(agentsDir, "active", "meta.json"), 0);
        const { agents } = await readRepoAgents(repo, "app", false);
        expect(toRemoteAgents(agents).map(a => a.id)).toEqual(["starting"]);
      }
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  test("keeps exactly the thirteen allowed fields and leaves out the system coordinator", () => {
    const worker = fullAgent("agent-1", {
      created_epoch: 1_700_000_000, model: "codex:gpt-5.1", sandbox: { enabled: false, rawAllow: [], domains: [] },
      paths: { allowRead: ["/repos/shared", "/opt/tools"], allowWrite: ["/tmp/out"], deny: [] },
    });
    // A nicknamed repo: shown as "library", keyed by its registry name "lib".
    const bare = makeAgent({ id: "agent-2", repoName: "library", repoRegistryName: "lib", repoPath: "/repos/lib", state: "waiting" });
    bare.meta.created_epoch = 1_700_000_060;
    const system = fullAgent("agent-sys", { agentType: SYSTEM_COORDINATOR_TYPE });
    const out = toRemoteAgents([worker, system, bare]);
    expect(out).toEqual([
      { id: "agent-1", nickname: "builder", repoName: "app", repoRegistryName: "app", repoPath: "/repos/app", state: "running", agentType: "worker", manager: "agent-mgr", createdEpoch: 1_700_000_000, model: "codex:gpt-5.1", icon: "◆", summary: "Builds the app",
        sandbox: "disabled" },
      // No summary: the prompt's excerpt. No sandbox block is enabled, as on the local panel.
      { id: "agent-2", nickname: null, repoName: "library", repoRegistryName: "lib", repoPath: "/repos/lib", state: "waiting", agentType: null, manager: null, createdEpoch: 1_700_000_060, model: "claude:sonnet", icon: "◆", summary: "test prompt", sandbox: "enabled" },
    ]);
    for (const entry of out) expect(Object.keys(entry).sort()).toEqual(ALLOWED_KEYS);
    expect(JSON.stringify(out)).not.toContain("SECRET");
    expect(JSON.stringify(out)).not.toContain("secret");
    // The path lists cross only in the selected agent's agent-probe reply.
    for (const path of ["/repos/shared", "/opt/tools", "/tmp/out"]) expect(JSON.stringify(out)).not.toContain(path);
  });
});

describe("decodeAgentsReply", () => {
  test("rebuilds each entry from the allowed fields only, and strips control characters", () => {
    const { repos, agents } = decodeAgentsReply(
      encode({
        op: "agents", coordinator: { state: "running" }, questions: [],
        repos: [{ registryName: "ap\u202ep", displayName: "App\n", path: "/private" }],
        agents: [{ id: "agent-1", repoName: "app\x1b[31m", repoRegistryName: "app\x1b[31m", repoPath: "/r", state: "running", createdEpoch: 1_700_000_000, icon: "⚙", summary: "Builds the app", sandbox: "disabled" as const, prompt: "leak", extra: { x: 1 } }],
      }),
    );
    expect(repos).toEqual([{ registryName: "app", displayName: "App", remoteUrl: null, relPath: null }]);
    expect(agents).toEqual([{ id: "agent-1", nickname: null, repoName: "app[31m", repoRegistryName: "app[31m", repoPath: "/r", state: "running", agentType: null, manager: null, createdEpoch: 1_700_000_000, model: null, icon: "⚙", summary: "Builds the app", sandbox: "disabled" as const }]);
    expect(Object.keys(agents[0]!).sort()).toEqual(ALLOWED_KEYS);
  });

  test("createdEpoch is required and must be a number: the tree sorts by it", () => {
    const reply = (extra: Record<string, unknown>) => encode({ op: "agents", coordinator: null, questions: [], repos: [],
      agents: [{ id: "a", repoName: "app", repoRegistryName: "app", repoPath: "/r", state: "running", icon: "⚙", summary: "", sandbox: "disabled" as const, ...extra }] });
    expect(decodeAgentsReply(reply({ createdEpoch: 1_700_000_000 })).agents[0]!.createdEpoch).toBe(1_700_000_000);
    for (const bad of [{}, { createdEpoch: null }, { createdEpoch: "1700000000" }, { createdEpoch: true }]) {
      expect(() => decodeAgentsReply(reply(bad))).toThrow(new PeerProtocolError("agent 0 in the reply is malformed"));
    }
  });

  test("model is optional: omission or null decode as null, and any other type fails the reply", () => {
    const reply = (extra: Record<string, unknown>) => encode({ op: "agents", coordinator: null, questions: [], repos: [],
      agents: [{ id: "a", repoName: "app", repoRegistryName: "app", repoPath: "/r", state: "running", createdEpoch: 0, icon: "⚙", summary: "", sandbox: "disabled" as const, ...extra }] });
    expect(decodeAgentsReply(reply({ model: "codex:gpt-5.1" })).agents[0]!.model).toBe("codex:gpt-5.1");
    expect(decodeAgentsReply(reply({})).agents[0]!.model).toBeNull();
    expect(decodeAgentsReply(reply({ model: null })).agents[0]!.model).toBeNull();
    for (const bad of [{ model: 7 }, { model: { cli: "codex" } }]) {
      expect(() => decodeAgentsReply(reply(bad))).toThrow(new PeerProtocolError("agent 0 in the reply is malformed"));
    }
  });

  test("a repo's remoteUrl and relPath round-trip; absent or null decode as null, and any other type fails the reply", () => {
    const sent: PeerSnapshot = { coordinator: null, repos: [
      { registryName: "foo", displayName: "Foo", remoteUrl: "git@github.com:owner/Foo.git", relPath: "swift-packages/Foo" },
      { registryName: "bar", displayName: "bar", remoteUrl: null, relPath: null },
    ], agents: [], questions: [] };
    expect(decodeAgentsReply(encodeAgentsReply(sent))).toEqual(sent);
    const absent = decodeAgentsReply(encode({ op: "agents", coordinator: null, agents: [], questions: [], repos: [{ registryName: "foo", displayName: "Foo" }] }));
    expect(absent.repos).toEqual([{ registryName: "foo", displayName: "Foo", remoteUrl: null, relPath: null }]);
    // A URL that is empty or carries a control or format character is dropped,
    // not cleaned into another URL. Anything else is kept as sent:
    // checkCloneUrl checks it when `c` is pressed and again in cloneRepo.
    const urlOf = (remoteUrl: string) =>
      decodeAgentsReply(encode({ op: "agents", coordinator: null, agents: [], questions: [], repos: [{ registryName: "foo", displayName: "Foo", remoteUrl }] })).repos[0]!.remoteUrl;
    for (const dropped of ["", "ext::sh\x1b[31m", "git@host:o/r\n", "git@host:o/r\0", "https://h/o/\u202er", "git@host:o/\u200br"]) {
      expect(urlOf(dropped)).toBeNull();
    }
    for (const kept of ["git@github.com:owner/Foo.git", "ext::ssh", "https://h/o/r"]) expect(urlOf(kept)).toBe(kept);
    for (const bad of [{ remoteUrl: 1 }, { remoteUrl: {} }, { relPath: ["a"] }, { relPath: false }]) {
      expect(() => decodeAgentsReply(encode({ op: "agents", coordinator: null, agents: [], questions: [], repos: [{ registryName: "foo", displayName: "Foo", ...bad }] })))
        .toThrow(new PeerProtocolError("repo 0 in the reply is malformed"));
    }
  });

  test("a relPath that could leave the clone root, or is unsafe to join, is dropped to null", () => {
    const relPathOf = (relPath: string) =>
      decodeAgentsReply(encode({ op: "agents", coordinator: null, agents: [], questions: [], repos: [{ registryName: "foo", displayName: "Foo", remoteUrl: "https://h/foo", relPath }] })).repos[0]!.relPath;
    for (const kept of ["Foo", "swift-packages/Foo", "a/b/c/Foo", "dots.in.name/..Foo", "x".repeat(512), ".github/Foo", "swift/Foo.git", "itsybitsy/Foo"]) {
      expect(relPathOf(kept)).toBe(kept);
    }
    for (const dropped of [
      "/Users/me/Developer/Foo", "../Foo", "a/../../Foo", "a/./Foo", "./Foo", "a//Foo", "a/Foo/", "", "..",
      "a\\..\\Foo", "a\0/Foo", "a\n/Foo", "a/.\u200b./Foo", "x".repeat(513),
      // A clone at <root>/.git would make the clone root a repo the peer configured.
      ".git", "swift/.git", "a/.GIT/x", ".Git",
      // One under a repo's runtime dir would plant a fake agent folder ib reads.
      ".itsybitsy", "foo/.itsybitsy/agents/x", ".ItsyBitsy",
      // APFS folds the long s to s; the fold also takes the dotless ı to i, more than APFS does.
      ".itſybitſy", "a/.itſybitſy/agents/x", ".gıt",
    ]) {
      expect(relPathOf(dropped)).toBeNull();
    }
  });

  test("strips format characters too: bidi overrides and isolates, zero-width marks, the BOM", () => {
    // U+202E RIGHT-TO-LEFT OVERRIDE, U+2066 LEFT-TO-RIGHT ISOLATE, U+200B ZERO WIDTH SPACE,
    // U+200D ZERO WIDTH JOINER, U+FEFF BOM, U+00AD SOFT HYPHEN: all \p{Cf}.
    const cf = "‮⁦​‍﻿­";
    const { agents: [agent] } = decodeAgentsReply(
      encode({
        op: "agents", coordinator: { state: "running" }, questions: [],
        repos: [{ registryName: "ap\u202ep", displayName: "App\n", path: "/private" }],
        agents: [{ id: `agent${cf}-1`, nickname: `nick${cf}`, repoName: `app${cf}`, repoRegistryName: `app${cf}`, repoPath: `/r${cf}`, state: `run${cf}ning`, agentType: `w${cf}`, manager: `m${cf}`, createdEpoch: 1_700_000_000, model: `codex:${cf}gpt`, icon: `⚙${cf}`, summary: `Builds${cf} the app`,
          sandbox: "disabled" }],
      }),
    );
    expect(agent).toEqual({ id: "agent-1", nickname: "nick", repoName: "app", repoRegistryName: "app", repoPath: "/r", state: "running", agentType: "w", manager: "m", createdEpoch: 1_700_000_000, model: "codex:gpt", icon: "⚙", summary: "Builds the app", sandbox: "disabled" as const });
    for (const value of Object.values(agent!)) if (typeof value === "string") expect(value).not.toMatch(/\p{Cf}/u);
    // An error reply's reason is cleaned the same way.
    expect(() => decodeAgentsReply(encode({ op: "error", reason: `bad‮reason` }))).toThrow(
      new PeerErrorReply("the other side reported: badreason"),
    );
  });

  test("an error reply, and anything malformed, throw", () => {
    expect(() => decodeAgentsReply(encode({ op: "error", reason: "unknown op \"x\"" }))).toThrow(
      new PeerErrorReply('the other side reported: unknown op "x"'),
    );
    expect(() => decodeAgentsReply(encode("not json"))).toThrow(new PeerProtocolError("reply is not JSON"));
    expect(() => decodeAgentsReply(encode([1]))).toThrow(new PeerProtocolError("reply is not a JSON object"));
    expect(() => decodeAgentsReply(encode({ op: "agents" }))).toThrow(new PeerProtocolError("reply is not an agent list"));
    expect(() => decodeAgentsReply(encode({ op: "agents", repos: [], agents: [{ id: 1 }] }))).toThrow(
      new PeerProtocolError("agent 0 in the reply is malformed"),
    );
    expect(() => decodeAgentsReply(encode({ op: "agents", agents: [] }))).toThrow("reply has no repo list");
    for (const repo of [null, {}, { registryName: "app" }, { registryName: 2, displayName: "App" }]) {
      expect(() => decodeAgentsReply(encode({ op: "agents", agents: [], repos: [repo] }))).toThrow("repo 0 in the reply is malformed");
    }
    // repoRegistryName is required, like repoName: rows are keyed by it.
    const noRegistryName = { id: "a", repoName: "app", repoPath: "/r", state: "running" };
    expect(() => decodeAgentsReply(encode({ op: "agents", repos: [], agents: [noRegistryName] }))).toThrow(
      new PeerProtocolError("agent 0 in the reply is malformed"),
    );
    expect(() => decodeAgentsReply(new Uint8Array([0xff, 0xfe]))).toThrow(new PeerProtocolError("reply is not UTF-8"));
  });

  test("a list over 1 MB is sent as an error reply", () => {
    const big: RemoteAgent[] = [{ id: "x".repeat(PEER_MAX_REPLY_BYTES), nickname: null, repoName: "r", repoRegistryName: "r", repoPath: "/r", state: "running", agentType: null, manager: null, createdEpoch: 0, model: null, icon: "⚙", summary: "", sandbox: "disabled" as const }];
    expect(() => decodeAgentsReply(encodeAgentsReply({ coordinator: null, repos: [], agents: big, questions: [] }))).toThrow(
      new PeerErrorReply(`the other side reported: the agent list is over ${PEER_MAX_REPLY_BYTES} bytes`),
    );
  });
});

describe("questions in the agents reply", () => {
  const question = (agent: string, repoPath: string, id = `q-${agent}`): PendingQuestion =>
    ({ id, agent, question: "Proceed?", timestamp: "2026-11-24T10:00:00Z", status: "pending", repoPath });
  const wire = (agent: string, extra: Record<string, unknown> = {}) =>
    ({ id: `q-${agent}`, agent, repoRegistryName: "app", question: "Proceed?", timestamp: "2026-11-24T10:00:00Z", ...extra });
  const reply = (questions: unknown) => encode({
    op: "agents", coordinator: null, repos: [{ registryName: "app", displayName: "App" }], questions,
    agents: [{ id: "agent-1", repoName: "App", repoRegistryName: "app", repoPath: "/repos/app", state: "waiting", createdEpoch: 1_700_000_000, icon: "⚙", summary: "", sandbox: "disabled" as const }],
  });

  test("peerSnapshot sends only the questions of agents it sends, named by their repo registry name", () => {
    const worker = makeAgent({ id: "agent-1", repoName: "library", repoRegistryName: "lib", repoPath: "/repos/lib", state: "waiting" });
    const system = fullAgent("agent-sys", { agentType: SYSTEM_COORDINATOR_TYPE });
    const snapshot = peerSnapshot([], [worker, system], [
      question("agent-1", "/repos/lib"),
      question("agent-1", "/repos/other"), // the same id in a repo the reply has no agent for
      question("agent-sys", "/repos/app"),
      question("agent-gone", "/repos/lib"),
    ], undefined, new Map());
    expect(snapshot.questions).toEqual([
      { id: "q-agent-1", agent: "agent-1", repoRegistryName: "lib", question: "Proceed?", timestamp: "2026-11-24T10:00:00Z" },
    ]);
    expect(decodeAgentsReply(encodeAgentsReply(snapshot)).questions).toEqual(snapshot.questions);
  });

  test("the dialer requires the list and every field, drops extra fields and unknown askers, and cleans the text", () => {
    const { questions } = decodeAgentsReply(reply([
      wire("agent-1", { id: "q-1‮", question: "Line one\tx\nLine​ two\x1b[31m\r", timestamp: "2026\n-11", status: "pending", prompt: "leak" }),
      wire("agent-2"),
      wire("agent-1", { repoRegistryName: "other" }),
    ]));
    expect(questions).toEqual([
      { id: "q-1", agent: "agent-1", repoRegistryName: "app", question: "Line one   x\nLine two[31m", timestamp: "2026-11" },
    ]);
    expect(() => decodeAgentsReply(encode({ op: "agents", coordinator: null, repos: [], agents: [] }))).toThrow(
      new PeerProtocolError("reply has no question list"),
    );
    for (const key of ["id", "agent", "repoRegistryName", "question", "timestamp"]) {
      expect(() => decodeAgentsReply(reply([wire("agent-1"), wire("agent-1", { [key]: undefined })]))).toThrow(
        new PeerProtocolError("question 1 in the reply is malformed"),
      );
      expect(() => decodeAgentsReply(reply([wire("agent-1", { [key]: 7 })]))).toThrow("question 0 in the reply is malformed");
    }
    expect(() => decodeAgentsReply(reply([null]))).toThrow("question 0 in the reply is malformed");
    expect(() => decodeAgentsReply(reply({}))).toThrow("reply has no question list");
  });
});

describe("requestAgents", () => {
  test("a reply over 1 MB rejects with a protocol error, not a parse", async () => {
    const link = createMemoryLink(ID_A, ID_B);
    // A responder that ignores the cap: it answers with more than 1 MB.
    const responder = (async () => {
      const stream = await link.b.acceptBi();
      await stream.readToEnd(PEER_MAX_REQUEST_BYTES);
      const agents = [{ id: "x".repeat(PEER_MAX_REPLY_BYTES), nickname: null, repoName: "r", repoRegistryName: "r", repoPath: "/r", state: "running", agentType: null, manager: null }];
      await stream.writeAll(encode({ op: "agents", agents }));
      await stream.finish();
    })();
    await expect(requestAgents(link.a)).rejects.toThrow(new PeerProtocolError(`reply longer than ${PEER_MAX_REPLY_BYTES} bytes`));
    await responder;
    link.a.close(PEER_CLOSE.done, "done");
  });

  /** A request on `link.a` whose far end has read it and not answered; `asks` counts keepOpenOnTimeout calls. */
  async function stalledAgentsRequest(keep: () => boolean) {
    const link = createMemoryLink(ID_A, ID_B);
    const clock = createFakeClock();
    const timedOut = new Error("request timed out");
    const state = { asks: 0, settled: false };
    const request = requestAgents(link.a, clock.setTimer, timedOut, () => { state.asks++; return keep(); })
      .catch(err => err).finally(() => { state.settled = true; });
    const far = await link.b.acceptBi();
    await far.readToEnd(PEER_MAX_REQUEST_BYTES);
    await Bun.sleep(0);
    clock.advance(PEER_REQUEST_TIMEOUT_MS); await Bun.sleep(0); clock.advance(749);
    expect(state.asks).toBe(0); // still within the grace
    clock.advance(1);
    await Bun.sleep(0);
    return { link, clock, timedOut, state, request, far };
  }

  test("a timeout whose reply stalls past the grace and is not kept closes the connection", async () => {
    const { link, timedOut, state, request } = await stalledAgentsRequest(() => false);
    expect(await request).toBe(timedOut);
    expect(state.asks).toBe(1);
    expect(link.b.closeInfo()).toEqual({ byPeer: true, code: PEER_CLOSE.error, reason: "send reset stalled" });
  });

  test("a kept timeout keeps the connection and keeps waiting: the late reply is the answer", async () => {
    const { link, state, request, far } = await stalledAgentsRequest(() => true);
    expect(state.asks).toBe(1);
    expect(link.b.closeInfo()).toBeNull();
    // Still pending, so a caller's request slot stays taken.
    expect(state.settled).toBe(false);
    const late = { coordinator: null, repos: [], agents: [], questions: [] };
    await far.writeAll(encodeAgentsReply(late));
    await far.finish();
    expect(await request).toEqual(late);
    expect(state.asks).toBe(1);
    expect(link.b.closeInfo()).toBeNull();
    link.a.close(PEER_CLOSE.done, "done");
  });

  test("a kept timeout asks again every timeout interval and closes at the first no", async () => {
    let keep = true;
    const { link, clock, timedOut, state, request } = await stalledAgentsRequest(() => keep);
    clock.advance(PEER_REQUEST_TIMEOUT_MS); await Bun.sleep(0);
    expect(state.asks).toBe(2);
    expect(state.settled).toBe(false);
    keep = false;
    clock.advance(PEER_REQUEST_TIMEOUT_MS - 1); await Bun.sleep(0);
    expect(state.asks).toBe(2);
    clock.advance(1);
    expect(await request).toBe(timedOut);
    expect(state.asks).toBe(3);
    expect(link.b.closeInfo()).toEqual({ byPeer: true, code: PEER_CLOSE.error, reason: "send reset stalled" });
    expect(clock.pending()).toBe(0);
  });

  test("a stalled teardown that is not the request's own timeout closes without asking", async () => {
    const link = createMemoryLink(ID_A, ID_B);
    const clock = createFakeClock();
    const open = link.a.openBi.bind(link.a);
    spyOn(link.a, "openBi").mockImplementation(async () => {
      const stream = await open();
      stream.writeAll = async () => { throw new Error("request half stopped"); };
      return stream;
    });
    let asks = 0;
    const request = requestAgents(link.a, clock.setTimer, new Error("request timed out"), () => { asks++; return true; }).catch(err => err);
    await link.b.acceptBi(); // never answered
    await Bun.sleep(0);
    clock.advance(750);
    expect(String(await request)).toContain("request half stopped");
    expect(asks).toBe(0);
    expect(link.b.closeInfo()).toMatchObject({ byPeer: true, code: PEER_CLOSE.error });
  });
});

test("formatLinkUptime: seconds under a minute, then minutes and seconds, then hours and minutes", () => {
  expect([0, 999, 45_000, 59_999, 60_000, 7 * 60_000 + 12_000, 7 * 60_000 + 5_000, 3_599_999, 3_600_000, 2 * 3_600_000 + 3 * 60_000 + 59_000, 27 * 3_600_000, -5]
    .map(formatLinkUptime)).toEqual(["0s", "0s", "45s", "59s", "1m00s", "7m12s", "7m05s", "59m59s", "1h00m", "2h03m", "27h00m", "0s"]);
});

describe("serveTrustedConnection", () => {
  const snapshot = () => peerSnapshot([
    { name: "app", path: "/repos/app" },
    { name: "empty", nickname: "No agents", path: "/repos/empty" },
  ], [fullAgent("agent-1")], [], "waiting", new Map([["/repos/app", { remoteUrl: "git@github.com:owner/app.git", relPath: "tools/app" }]]));

  test("answers a peer's agents requests, each on its own stream, over one connection", async () => {
    const side = serve({ snapshot });
    expect(await requestAgents(side.a)).toEqual(snapshot());
    expect(await requestAgents(side.a)).toEqual(snapshot());
    expect(snapshot().coordinator).toEqual({ state: "waiting" });
    // A repo the clone-info cache has not read yet reports null for both fields.
    expect(snapshot().repos).toEqual([
      { registryName: "app", displayName: "app", remoteUrl: "git@github.com:owner/app.git", relPath: "tools/app" },
      { registryName: "empty", displayName: "No agents", remoteUrl: null, relPath: null },
    ]);
    expect(side.snapshots()).toBe(2);
    // One check at the connection's accept, then two per request: when its
    // stream is accepted and right before it is answered.
    expect(side.checks()).toBe(5);
    expect(side.a.closeInfo()).toBeNull();
    side.a.close(PEER_CLOSE.done, "done");
    await side.done;
  });

  test("an id not in peers.json is closed before anything is read, and the handler never runs", async () => {
    const side = serve({ peers: new Set(), snapshot });
    const reply = await rawRequest(side.a, encode({ op: "agents" }));
    expect(reply).toBeInstanceOf(Error);
    expect(side.a.closeInfo()).toEqual({ byPeer: true, code: PEER_CLOSE.notPeer, reason: "not a peer" });
    await side.done;
    expect(side.snapshots()).toBe(0);
    expect(side.checks()).toBe(1);
    expect(side.logs).toContain(`peer link: closed a connection from ${ID_A.slice(0, 10)}: not a peer`);
  });

  test("a peer removed while connected: its next request on the same connection is refused", async () => {
    const side = serve({ snapshot });
    expect(await requestAgents(side.a)).toEqual(snapshot());
    side.peers.delete(ID_A);
    await expect(requestAgents(side.a)).rejects.toThrow();
    expect(side.a.closeInfo()).toEqual({ byPeer: true, code: PEER_CLOSE.notPeer, reason: "not a peer" });
    expect(side.snapshots()).toBe(1);
    await side.done;
    expect(side.logs).toContain(`peer link: refused a request from ${ID_A.slice(0, 10)}: no longer a peer; closing`);
  });

  test("a stream opened while trusted but finished after the removal gets no answer: closed as not a peer", async () => {
    const side = serve({ snapshot });
    const stream = await side.a.openBi();
    // The connection's check and the stream's accept-time check both pass.
    await waitFor(() => side.checks() === 2, { message: "stream accepted" });
    side.peers.delete(ID_A); // `ib peer remove` while the request is still open
    await stream.writeAll(encode({ op: "agents" }));
    await stream.finish();
    expect(await stream.readToEnd(PEER_MAX_REPLY_BYTES).catch((err: Error) => err)).toBeInstanceOf(Error);
    expect(side.a.closeInfo()).toEqual({ byPeer: true, code: PEER_CLOSE.notPeer, reason: "not a peer" });
    expect(side.snapshots()).toBe(0);
    expect(side.checks()).toBe(3);
    await side.done;
    expect(side.logs).toContain(`peer link: refused a request from ${ID_A.slice(0, 10)}: no longer a peer; closing`);
  });

  test("an unknown op gets an error reply and the connection stays usable", async () => {
    const side = serve({ snapshot });
    expect(decodeText(await rawRequest(side.a, encode({ op: "prompts" })))).toEqual({ op: "error", reason: 'unknown op "prompts"' });
    expect(side.a.closeInfo()).toBeNull();
    expect(await requestAgents(side.a)).toEqual(snapshot());
    side.a.close(PEER_CLOSE.done, "done");
    await side.done;
  });

  test("non-framed reads renew their idle deadline on each fragment", async () => {
    const side = serve({ snapshot });
    try {
      const stream = await side.a.openBi();
      const bytes = encode({ op: "agents" });
      await stream.writeAll(bytes.subarray(0, 3));
      await Bun.sleep(0);
      side.clock.advance(35_000);
      await stream.writeAll(bytes.subarray(3));
      await Bun.sleep(0);
      side.clock.advance(35_000);
      await stream.finish();
      expect(decodeAgentsReply(await stream.readToEnd(PEER_MAX_REPLY_BYTES))).toEqual(snapshot());
    }
    finally { side.a.close(0, "done"); await side.done; }
  });

  test.each([262144, 262145])("reads at most 262144 bytes for a %i-byte encoded new-agent request", async size => {
    const startAgent = mock(async () => "agent-id");
    const side = serve({ startAgent });
    const accept = side.b.acceptBi.bind(side.b);
    const limits: number[] = [];
    spyOn(side.b, "acceptBi").mockImplementationOnce(async () => {
      const stream = await accept();
      const read = stream.read.bind(stream);
      spyOn(stream, "read").mockImplementation(limit => { limits.push(limit); return read(limit); });
      return stream;
    });
    const request = { op: "new-agent", repo: "app", type: "worker", prompt: "é" };
    request.prompt += "x".repeat(size - encode(request).length);
    const reply = await rawRequest(side.a, encode(request));
    expect(limits[0]).toBe(1);
    expect(Math.max(...limits)).toBeLessThanOrEqual(64 * 1024);
    if (size === 262144) {
      expect(decodeText(reply)).toEqual({ ok: true, id: "agent-id" });
      expect(startAgent).toHaveBeenCalledTimes(1);
    } else {
      expect(reply).toBeInstanceOf(Error);
      expect(startAgent).not.toHaveBeenCalled();
      expect(side.a.closeInfo()).toMatchObject({ code: PEER_CLOSE.error });
    }
    side.a.close(0, "done");
  });

  for (const [label, bytes, reason] of [
    ["new-agent over 256 KB", encode({ op: "new-agent", prompt: "a".repeat(NEW_AGENT_MAX_REQUEST_BYTES) }), `request longer than ${NEW_AGENT_MAX_REQUEST_BYTES} bytes`],
    ["unknown op over 4096 bytes", encode({ op: "unknown", pad: "a".repeat(4096) }), "request longer than 4096 bytes"],
    ["not JSON", encode("{"), "request is not JSON"],
    ["not an object", encode([1, 2]), "request is not a JSON object"],
    ["no op", encode({ agents: true }), "request has no op"],
    ["not UTF-8", new Uint8Array([0xc3, 0x28]), "request is not UTF-8"],
    ["over 4096 bytes", encode({ op: "agents", pad: "x".repeat(PEER_MAX_REQUEST_BYTES) }), `request longer than ${PEER_MAX_REQUEST_BYTES} bytes`],
  ] as const) {
    test(`a malformed request (${label}) closes the connection with code 3`, async () => {
      const side = serve({ snapshot });
      expect(await rawRequest(side.a, bytes)).toBeInstanceOf(Error);
      expect(side.a.closeInfo()).toEqual({ byPeer: true, code: PEER_CLOSE.error, reason });
      expect(side.snapshots()).toBe(0);
      await side.done;
    });
  }

  test("a snapshot that throws gets an error reply, not a crash", async () => {
    const side = serve({
      snapshot: () => {
        throw new Error("watcher gone");
      },
    });
    await expect(requestAgents(side.a)).rejects.toThrow(new PeerErrorReply("the other side reported: internal error"));
    expect(side.logs).toContain(`peer link: could not build the agent list for ${ID_A.slice(0, 10)}: watcher gone`);
    expect(await requestAgents(side.a).catch((err: Error) => err.message)).toBe("the other side reported: internal error");
    side.a.close(PEER_CLOSE.done, "done");
    await side.done;
  });

  test("the dialer closing mid-request ends the handler quietly", async () => {
    const side = serve({ snapshot });
    const stream = await side.a.openBi();
    await stream.writeAll(encode({ op: "agents" }));
    side.a.close(PEER_CLOSE.done, "done");
    await side.done;
    await waitFor(() => side.b.closeInfo() !== null, { message: "B sees the close" });
    expect(side.logs.filter((line) => line.includes("closing"))).toEqual([]);
  });
});

describe("the acceptor's connection log lines (SPEC §20.4)", () => {
  const ID = ID_A.slice(0, 10);
  const empty = (): PeerSnapshot => ({ coordinator: null, repos: [], agents: [], questions: [] });
  const disconnected = (logs: string[]) => waitFor(() => logs.some((line) => line.includes(": disconnected (")), { message: "disconnect line" });
  /** A lookup that never settles on its own: only the connection's close or the IO deadline ends it. */
  const hang = () => new Promise<never>(() => {});

  test("a trusted connection's close writes the shared disconnect line: name, uptime since it passed the allowlist, and the close's reason", async () => {
    const side = serve({ snapshot: empty });
    await requestAgents(side.a, side.clock.setTimer);
    side.clock.jump(2 * 3_600_000 + 3 * 60_000 + 12_000);
    side.a.close(PEER_CLOSE.done, "shutting down");
    await side.done;
    await disconnected(side.logs);
    expect(side.logs).toEqual([
      `peer link: ${ID} connected`,
      `peer link: Alice (${ID}): disconnected (accepted, up 2h03m): closed by the other side`,
    ]);
  });

  test("a close by this side logs the line too, with the transport's own reason", async () => {
    const side = serve({ snapshot: empty });
    await requestAgents(side.a, side.clock.setTimer);
    side.clock.jump(45_000);
    side.b.close(PEER_CLOSE.done, "shutting down");
    await side.done;
    await disconnected(side.logs);
    expect(side.logs).toContain(`peer link: Alice (${ID}): disconnected (accepted, up 45s): closed`);
  });

  test("a peer with no name is shown by its short id in both places", async () => {
    const side = serve({ snapshot: empty, lookup: async () => "" });
    await requestAgents(side.a, side.clock.setTimer);
    side.a.close(PEER_CLOSE.done, "done");
    await disconnected(side.logs);
    expect(side.logs).toContain(`peer link: ${ID} (${ID}): disconnected (accepted, up 0s): closed by the other side`);
  });

  test("a connection refused at the allowlist writes no disconnect line", async () => {
    const side = serve({ peers: new Set(), snapshot: empty });
    expect(await rawRequest(side.a, encode({ op: "agents" }))).toBeInstanceOf(Error);
    await side.done;
    await Bun.sleep(5);
    expect(side.logs).toEqual([`peer link: closed a connection from ${ID}: not a peer`]);
  });

  test("a failed lookup at the connection's accept refuses with its error and code 3, not as 'not a peer'", async () => {
    const side = serve({ snapshot: empty, lookup: async (check) => check === 1 ? Promise.reject(new Error("peers.json: EIO")) : "Alice" });
    expect(await rawRequest(side.a, encode({ op: "agents" }))).toBeInstanceOf(Error);
    expect(side.a.closeInfo()).toEqual({ byPeer: true, code: PEER_CLOSE.error, reason: "pairing lookup failed" });
    await side.done;
    await Bun.sleep(5);
    expect(side.logs).toEqual([`peer link: closed a connection from ${ID}: pairing lookup failed: peers.json: EIO`]);
  });

  test.each([
    ["the dialer", "closed by the other side"],
    ["this side", "closed"],
  ] as const)("an accept-time lookup cut short by a close from %s writes what closed, not a refusal", async (closer, reason) => {
    const pending = Promise.withResolvers<void>();
    const side = serve({ snapshot: empty, lookup: async () => {
      pending.resolve();
      return hang();
    } });
    await pending.promise;
    (closer === "the dialer" ? side.a : side.b).close(PEER_CLOSE.done, "shutting down");
    await side.done;
    expect(side.logs).toEqual([`peer link: connection from ${ID} closed during its pairing check: ${reason}`]);
    // This side closed nothing on its own: no code 3 "pairing lookup failed".
    if (closer === "the dialer") expect(side.b.closeInfo()).toEqual({ byPeer: true, code: PEER_CLOSE.done, reason: "shutting down" });
  });

  test.each([[2, "when its stream is accepted"], [3, "right before the answer"]] as const)(
    "a lookup cut short by the connection closing (check %i, %s) writes no refusal: the disconnect line covers it", async (check) => {
      const pending = Promise.withResolvers<void>();
      const side = serve({ snapshot: empty, lookup: async (n) => {
        if (n !== check) return "Alice";
        pending.resolve();
        return hang();
      } });
      const stream = await side.a.openBi();
      await stream.writeAll(encode({ op: "agents" }));
      await stream.finish();
      await pending.promise;
      side.a.close(PEER_CLOSE.done, "done");
      await side.done;
      await disconnected(side.logs);
      await Bun.sleep(5);
      expect(side.snapshots()).toBe(0);
      expect(side.logs).toEqual([
        `peer link: ${ID} connected`,
        `peer link: Alice (${ID}): disconnected (accepted, up 0s): closed by the other side`,
      ]);
    });

  test.each([
    [2, "throws", "peers.json: EIO", "0s"],
    [2, "misses the IO deadline", "No progress for 60000 ms", "1m00s"],
    [3, "throws", "peers.json: EIO", "0s"],
    [3, "misses the IO deadline", "No progress for 60000 ms", "1m00s"],
  ] as const)("a lookup that fails for another reason (check %i %s) refuses with its error and closes with code 3", async (check, how, detail, up) => {
    const pending = Promise.withResolvers<void>();
    const side = serve({ snapshot: empty, lookup: async (n) => {
      if (n !== check) return "Alice";
      pending.resolve();
      return how === "throws" ? Promise.reject(new Error(detail)) : hang();
    } });
    const reply = rawRequest(side.a, encode({ op: "agents" }));
    await pending.promise;
    if (how !== "throws") side.clock.advance(60_000);
    expect(await reply).toBeInstanceOf(Error);
    expect(side.a.closeInfo()).toEqual({ byPeer: true, code: PEER_CLOSE.error, reason: "pairing lookup failed" });
    await side.done;
    await disconnected(side.logs);
    expect(side.snapshots()).toBe(0);
    // One line names the failure; the wrapper's own `pairing lookup failed:` line is not added.
    expect(side.logs).toEqual([
      `peer link: ${ID} connected`,
      `peer link: refused a request from ${ID}: pairing lookup failed: ${detail}; closing`,
      `peer link: Alice (${ID}): disconnected (accepted, up ${up}): closed`,
    ]);
  });

  test.each([[12_300, "12.3"], [5_000, "5.0"], [4_999, null]] as const)("an agents answer that takes %i ms from the stream's accept to the written reply: logged from 5 s", async (ms, shown) => {
    const holder: { jump?: (ms: number) => void } = {};
    const side = serve({ snapshot: () => { holder.jump!(ms); return empty(); } });
    holder.jump = side.clock.jump;
    await requestAgents(side.a, side.clock.setTimer);
    await Bun.sleep(5); // the dialer has its reply before the responder's finish() returns
    const answered = side.logs.filter((line) => line.startsWith("peer link: answered"));
    expect(answered).toEqual(shown === null ? [] : [`peer link: answered agents for Alice (${ID}) in ${shown} s`]);
    side.a.close(PEER_CLOSE.done, "done");
  });

  // A slow pairing re-check before the answer counts too: the time runs from the stream's accept.
  test.each(["agents", "coordinator-pane", "agent-pane", "agent-prompt", "agent-diff", "agent-diff-text", "agent-status", "agent-log", "agent-denials", "lifecycle", "acknowledge", "permissions", "agent-esc"])(
    "a slow %s answer is logged, even when the answer is an error reply", async (op) => {
      const holder: { jump?: (ms: number) => void } = {};
      const side = serve({ snapshot: empty, lookup: async (check) => {
        if (check === 3) holder.jump!(6_000);
        return "Alice";
      } });
      holder.jump = side.clock.jump;
      expect(await rawRequest(side.a, encode({ op, repo: "app", id: "worker", lines: 200 }))).toBeInstanceOf(Uint8Array);
      // The dialer has its reply before the responder's finish() returns.
      await waitFor(() => side.logs.includes(`peer link: answered ${op} for Alice (${ID}) in 6.0 s`), { message: "answer line" });
      side.a.close(PEER_CLOSE.done, "done");
    });

  test.each([
    ["new-agent", { op: "new-agent", repo: "app", type: "worker", prompt: "hi" }],
    ["an unknown op", { op: "prompts" }],
  ] as const)("%s is not timed", async (_label, request) => {
    const holder: { jump?: (ms: number) => void } = {};
    const side = serve({ snapshot: empty, startAgent: async () => "worker-1", lookup: async (check) => {
      if (check === 3) holder.jump!(6_000);
      return "Alice";
    } });
    holder.jump = side.clock.jump;
    expect(await rawRequest(side.a, encode(request))).toBeInstanceOf(Uint8Array);
    await Bun.sleep(5);
    expect(side.logs.filter((line) => line.startsWith("peer link: answered"))).toEqual([]);
    side.a.close(PEER_CLOSE.done, "done");
  });

  test("a slow answer whose reply could not be written says so", async () => {
    const holder: { jump?: (ms: number) => void } = {};
    const checked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const side = serve({ snapshot: empty, lookup: async (check) => {
      if (check === 3) {
        holder.jump!(16_000);
        checked.resolve();
        await release.promise;
      }
      return "Alice";
    } });
    holder.jump = side.clock.jump;
    const stream = await side.a.openBi();
    await stream.writeAll(encode({ op: "agents" }));
    await stream.finish();
    await checked.promise;
    await stream.stopReceiving(); // the dialer gave up on this reply
    release.resolve();
    await waitFor(() => side.logs.some((line) => line.startsWith("peer link: answered")), { message: "answer line" });
    expect(side.logs).toContain(`peer link: answered agents for Alice (${ID}) in 16.0 s; writing the reply failed`);
    side.a.close(PEER_CLOSE.done, "done");
  });

  test("a handler's lookup cut short by the close adds no 'pairing lookup failed' line", async () => {
    const capturing = Promise.withResolvers<void>();
    const holder: { b?: MemoryConnection } = {};
    const side = serve({ snapshot: empty, captureCoordinator: async () => {
      capturing.resolve();
      await holder.b!.closed();
      return { state: "running", text: "late" };
    } });
    holder.b = side.b;
    const pane = requestPane(side.a, { op: "coordinator-pane" }, 200, side.clock.setTimer).catch((err: Error) => err);
    await capturing.promise;
    side.a.close(PEER_CLOSE.done, "done");
    expect(await pane).toBeInstanceOf(Error);
    await disconnected(side.logs);
    await Bun.sleep(5);
    expect(side.logs).toEqual([
      `peer link: ${ID} connected`,
      `peer link: Alice (${ID}): disconnected (accepted, up 0s): closed by the other side`,
    ]);
  });
});


test("lifecycle requests run the receiver’s local commands, return merge errors and resolve retired agents", async () => {
  const repo = await mkdtemp(join(tmpdir(), "ib-peer-lifecycle-"));
  const deps = await lifecycleFixture(repo);
  const side = serve({ lifecycle: (req, name) => acceptRemoteLifecycle(req, name, deps, () => {}) });
  const target = { id: "worker", repo: "app" };
  try {
    const ask = (request: Parameters<typeof requestLifecycle>[1]) => requestLifecycle(side.a, request, "Laptop", side.clock.setTimer);
    expect(await ask({ ...target, action: "merge", checkOnly: true })).toEqual({ output: "Ready" });
    expect(deps.mergeAgent).not.toHaveBeenCalled();
    deps.mergeAgent.mockResolvedValueOnce({ ok: false, exitCode: 1, stderr: "Merge conflict in app.ts", stdout: "" });
    await expect(ask({ ...target, action: "merge" })).rejects.toThrow("Merge conflict in app.ts");
    deps.mergeAgent.mockResolvedValueOnce({ ok: true, exitCode: 0, stdout: "Merged one commit", stderr: "" });
    expect(await ask({ ...target, action: "merge", keep: true, force: true })).toEqual({ output: "Merged one commit" });
    // The merge names this machine, for a failed push's retry hint.
    expect(deps.mergeAgent.mock.calls.at(-1)).toEqual([expect.objectContaining({ id: "worker" }), repo, { keep: true, _peerRequest: { machine: "Studio" } }]);
    await ask({ ...target, action: "resume" });
    // Pause reads the agent's live state first, without reaping: pauseAgent
    // sees the detected state, not the "unknown" the agent is read with.
    deps.detectAgentStates.mockImplementationOnce(async agents => { agents[0]!.state = "running"; });
    let pausedState: string | undefined;
    deps.pauseAgent.mockImplementationOnce(async agent => { pausedState = agent.state; return { ok: true, exitCode: 0, stdout: "", stderr: "" }; });
    await ask({ ...target, action: "pause" });
    expect(pausedState).toBe("running");
    expect(deps.detectAgentStates.mock.calls.at(-1)).toEqual([[expect.objectContaining({ id: "worker" })]]);
    expect(deps.pauseAgent.mock.calls).toEqual([[expect.objectContaining({ id: "worker" })]]);
    deps.pauseAgent.mockResolvedValueOnce({ ok: false, exitCode: 1, stdout: "", stderr: "Agent 'worker' is already stopped" });
    await expect(ask({ ...target, action: "pause" })).rejects.toThrow("Agent 'worker' is already stopped");
    await ask({ ...target, action: "retire" });
    await ask({ id: "worker", action: "rehire" });
    expect(deps.rehireAgent.mock.calls).toEqual([["worker", { repoPath: repo }]]);
    expect(deps.notice.mock.calls).toEqual(["merged", "resumed", "paused", "retired", "rehired"].map(verb => [`Alice ${verb} worker in App`, "info"]));
    deps.mergeAgent.mockResolvedValueOnce({ ok: true, exitCode: 0, stdout: "Nothing to merge: branch is current", stderr: "" });
    expect(await ask({ ...target, action: "merge", keep: true })).toEqual({ output: "Nothing to merge: branch is current" });
    expect(deps.notice.mock.calls.at(-1)?.[0]).toContain("Nothing to merge: branch is current");
  } finally {
    side.a.close(0, "done");
    await rm(repo, { recursive: true, force: true });
  }
});

test("a merge whose push failed on the receiver returns pushFailure beside its output", async () => {
  const repo = await mkdtemp(join(tmpdir(), "ib-peer-lifecycle-push-"));
  const deps = await lifecycleFixture(repo);
  const logs: string[] = [];
  const side = serve({ lifecycle: (req, name) => acceptRemoteLifecycle(req, name, deps, line => logs.push(line)) });
  const target = { id: "worker", repo: "app" };
  // git's whole error, as mergeAgent reports it: later lines indented.
  const pushFailure = "origin: To /remotes/origin.git\n  ! [rejected] main -> main (fetch first)\n  hint: Updates were rejected";
  const failed = { ok: true, exitCode: 0, pushFailure };
  // mergeAgent's stdout: the push's ✗ lines, then the warning whose hint names
  // this machine (from _peerRequest). Nothing else adds a hint.
  const report = "✗ origin: ! [rejected] main -> main (fetch first)\nWarning: merged, but the push of main failed. Run `ib push App` on Studio to push it to every remote.";
  const keptStdout = `Merged agent worker into main (1 commit(s), agent kept running)\n${report}`;
  const closedStdout = `Closed agent: worker (merged to main at abc)\n${report}`;
  try {
    const ask = (request: Parameters<typeof requestLifecycle>[1]) => requestLifecycle(side.a, request, "Laptop", side.clock.setTimer);
    // A closing merge's output is its teardown warnings, then its stdout. The
    // warnings also go apart, only when there are some.
    deps.mergeAgent.mockResolvedValueOnce({ ...failed, stdout: closedStdout, stderr: "" });
    expect(await ask({ ...target, action: "merge" })).toEqual({ output: closedStdout, pushFailure });
    deps.mergeAgent.mockResolvedValueOnce({ ...failed, stdout: closedStdout, stderr: "Could not remove the agent directory" });
    expect(await ask({ ...target, action: "merge" })).toEqual({
      output: `Could not remove the agent directory\n${closedStdout}`, pushFailure, warnings: "Could not remove the agent directory",
    });
    // --keep's output is the merge report, which already has the push lines and the hint.
    deps.mergeAgent.mockResolvedValueOnce({ ...failed, stdout: keptStdout, stderr: "" });
    expect(await ask({ ...target, action: "merge", keep: true })).toEqual({ output: keptStdout, pushFailure });
    // This machine's own header alert is red, without git's To/hint lines.
    expect(deps.notice.mock.calls).toEqual(Array(3).fill(
      ["Alice merged worker in App · push failed: origin: ! [rejected] main -> main (fetch first)", "error"]));
    // The log keeps the whole error, on one line.
    expect(logs).toEqual(Array(3).fill(
      "Alice merged worker in App · push failed: origin: To /remotes/origin.git ! [rejected] main -> main (fetch first) hint: Updates were rejected"));
  } finally {
    side.a.close(0, "done");
    await rm(repo, { recursive: true, force: true });
  }
});

test.each(["pushFailure", "warnings"])("a lifecycle reply with a non-string %s is malformed, so the outcome is unknown", async field => {
  const link = createMemoryLink(ID_A, ID_B);
  const clock = createFakeClock();
  const result = requestLifecycle(link.a, { action: "merge", repo: "app", id: "worker" }, "Laptop B", clock.setTimer)
    .catch((err: Error) => err);
  const stream = await link.b.acceptBi();
  await stream.readToEnd(4096);
  await stream.writeAll(encode({ ok: true, output: "", [field]: 7 }));
  await stream.finish();
  const error = await result;
  // As for any malformed lifecycle reply: the request was already sent.
  expect(error).toHaveProperty("message", "outcome unknown — check Laptop B");
  expect((error as Error).cause).toBeInstanceOf(PeerProtocolError);
  link.a.close(0, "done");
});

test("ambiguous retired nicknames suggest addresses on the paired machine", async () => {
  const repo = await mkdtemp(join(tmpdir(), "ib-peer-ambiguous-rehire-"));
  const deps = await lifecycleFixture(repo);
  const side = serve({ lifecycle: (req, name) => acceptRemoteLifecycle(req, name, deps, () => {}) });
  try {
    for (const id of ["first", "second"]) {
      await Bun.write(join(repo, ".itsybitsy", "archive", id, "meta.json"), JSON.stringify({ id, nickname: "reviewer" }));
    }
    for (const scope of [{}, { repo: "app" }]) {
      await expect(requestLifecycle(side.a, { ...scope, action: "rehire", id: "reviewer" }, "Laptop B", side.clock.setTimer))
        .rejects.toThrow("'reviewer' matches several agents; use 'Laptop B/App/first' or 'Laptop B/App/second'");
    }
    expect(deps.rehireAgent).not.toHaveBeenCalled();
  } finally {
    side.a.close(0, "done");
    await rm(repo, { recursive: true, force: true });
  }
});

test("dropping the trusted link after lifecycle FIN leaves the outcome unknown", async () => {
  const link = createMemoryLink(ID_A, ID_B);
  const clock = createFakeClock();
  const result = requestLifecycle(link.a, { action: "retire", repo: "app", id: "worker" }, "Laptop B", clock.setTimer);
  const stream = await link.b.acceptBi();
  expect(decodeText(await stream.readToEnd(4096))).toMatchObject({ op: "lifecycle", action: "retire", id: "worker" });
  link.b.close(0, "receiver stopped");
  await expect(result).rejects.toThrow("outcome unknown — check Laptop B");
});

test.each([["merge", 120000], ["retire", 30000], ["rehire", 30000], ["resume", 30000], ["pause", 30000]] as const)(
  "%s waits for its own deadline and reports the machine to check", async (action, ms) => {
    const link = createMemoryLink(ID_A, ID_B);
    const clock = createFakeClock();
    let settled = false;
    const pending = requestLifecycle(link.a, { action, id: "worker", repo: "app" }, "Laptop", clock.setTimer)
      .catch(err => err.message).finally(() => { settled = true; });
    await (await link.b.acceptBi()).readToEnd(4096);
    await Bun.sleep(0);
    clock.advance(ms - 1);
    await Bun.sleep(0);
    expect(settled).toBe(false);
    clock.advance(1);
    await Bun.sleep(0);
    clock.advance(750);
    expect(await pending).toBe("outcome unknown — check Laptop");
  });

describe("acknowledge", () => {
  test("runs the receiver's handler as the paired peer, and an error reply surfaces its reason", async () => {
    const calls: unknown[][] = [];
    const side = serve({ acknowledgeQuestion: async (repo, id, readPeerName) => {
      calls.push([repo, id, await readPeerName()]);
      if (id === "q-gone") throw new Error("Question 'q-gone' not found");
    } });
    try {
      await requestAcknowledge(side.a, "app", "q-1", side.clock.setTimer);
      expect(calls).toEqual([["app", "q-1", "Alice"]]);
      await expect(requestAcknowledge(side.a, "app", "q-gone", side.clock.setTimer))
        .rejects.toThrow(new PeerErrorReply("Question 'q-gone' not found"));
      expect(side.logs).toContain(`peer link: acknowledge from ${ID_A.slice(0, 10)} failed: Question 'q-gone' not found`);
      expect(side.a.closeInfo()).toBeNull();
    } finally {
      side.a.close(0, "done");
      await side.done;
    }
  });

  test("an unpaired caller is refused and the handler never runs", async () => {
    const acknowledgeQuestion = mock(async () => {});
    const side = serve({ peers: new Set(), acknowledgeQuestion });
    await expect(requestAcknowledge(side.a, "app", "q-1", side.clock.setTimer)).rejects.toThrow();
    expect(side.a.closeInfo()).toEqual({ byPeer: true, code: PEER_CLOSE.notPeer, reason: "not a peer" });
    expect(acknowledgeQuestion).not.toHaveBeenCalled();
    await side.done;
  });
});

describe("permissions", () => {
  test("reads and changes run the receiver's handler as the paired peer, and an error reply surfaces its reason", async () => {
    const calls: unknown[][] = [];
    const side = serve({ permissions: async (request, readPeerName) => {
      calls.push([request, await readPeerName()]);
      if (request.allow === "Read") throw new Error("Already in allow list");
      if (request.allow) return { canSpawnChildren: false, notifyError: "No active tmux session\nfor worker" };
      return { canSpawnChildren: request.canSpawnChildren ?? false };
    } });
    try {
      const ask = (change: { allow?: string; canSpawnChildren?: boolean }) =>
        requestPermissions(side.a, { repo: "app", id: "worker", ...change }, "Laptop", side.clock.setTimer);
      expect(await ask({})).toEqual({ canSpawnChildren: false });
      expect(await ask({ canSpawnChildren: true })).toEqual({ canSpawnChildren: true });
      // The reason the agent was not told comes back on one line.
      expect(await ask({ allow: "Bash(git status:*)" })).toEqual({ canSpawnChildren: false, notifyError: "No active tmux session for worker" });
      await expect(ask({ allow: "Read" })).rejects.toThrow(new PeerErrorReply("Already in allow list"));
      expect(calls).toEqual([
        [{ repo: "app", id: "worker" }, "Alice"],
        [{ repo: "app", id: "worker", canSpawnChildren: true }, "Alice"],
        [{ repo: "app", id: "worker", allow: "Bash(git status:*)" }, "Alice"],
        [{ repo: "app", id: "worker", allow: "Read" }, "Alice"],
      ]);
      expect(side.logs).toContain(`peer link: permissions request from ${ID_A.slice(0, 10)} failed: Already in allow list`);
      expect(side.a.closeInfo()).toBeNull();
    } finally {
      side.a.close(0, "done");
      await side.done;
    }
  });

  test("a malformed request is refused before the handler runs", async () => {
    const permissions = mock(async () => ({ canSpawnChildren: true }));
    const side = serve({ permissions });
    try {
      const raw = async (request: Record<string, unknown>) =>
        decodeText(await rawRequest(side.a, encode({ op: "permissions", repo: "app", id: "worker", ...request })));
      expect(await raw({ allow: "Read", canSpawnChildren: true })).toEqual({ op: "error", reason: "A permission request changes one thing" });
      expect(await raw({ allow: "Bash(foo; rm -rf /)" })).toEqual({ op: "error", reason: "Invalid permission entry" });
      expect(await raw({ id: "../x" })).toEqual({ op: "error", reason: "Invalid agent id" });
      expect(permissions).not.toHaveBeenCalled();
    } finally {
      side.a.close(0, "done");
      await side.done;
    }
  });

  test("an unpaired caller is refused and the handler never runs", async () => {
    const permissions = mock(async () => ({ canSpawnChildren: true }));
    const side = serve({ peers: new Set(), permissions });
    await expect(requestPermissions(side.a, { repo: "app", id: "worker", allow: "Read" }, "Laptop", side.clock.setTimer)).rejects.toThrow();
    expect(side.a.closeInfo()).toEqual({ byPeer: true, code: PEER_CLOSE.notPeer, reason: "not a peer" });
    expect(permissions).not.toHaveBeenCalled();
    await side.done;
  });

  test("dropping the link after a change's FIN leaves its outcome unknown; a read just fails", async () => {
    for (const [change, unknown] of [[{ canSpawnChildren: true }, true], [{ allow: "Read" }, true], [{}, false]] as const) {
      const link = createMemoryLink(ID_A, ID_B);
      const clock = createFakeClock();
      const result = requestPermissions(link.a, { repo: "app", id: "worker", ...change }, "Laptop B", clock.setTimer).catch((err: Error) => err);
      const stream = await link.b.acceptBi();
      expect(decodeText(await stream.readToEnd(4096))).toEqual({ op: "permissions", repo: "app", id: "worker", ...change });
      link.b.close(0, "receiver stopped");
      const error = await result;
      expect(error).toBeInstanceOf(Error);
      if (unknown) expect(error).toHaveProperty("message", "outcome unknown — check Laptop B");
      else expect(error).not.toHaveProperty("message", "outcome unknown — check Laptop B");
    }
  });

  test.each([{ ok: true }, { ok: true, canSpawnChildren: "yes" }, { ok: true, canSpawnChildren: true, notifyError: 7 }])(
    "a malformed reply %j fails the read and leaves a change's outcome unknown", async (reply) => {
      for (const change of [{}, { canSpawnChildren: true }]) {
        const link = createMemoryLink(ID_A, ID_B);
        const clock = createFakeClock();
        const result = requestPermissions(link.a, { repo: "app", id: "worker", ...change }, "Laptop B", clock.setTimer).catch((err: Error) => err);
        const stream = await link.b.acceptBi();
        await stream.readToEnd(4096);
        await stream.writeAll(encode(reply));
        await stream.finish();
        const error = await result;
        if ("canSpawnChildren" in change) {
          expect(error).toHaveProperty("message", "outcome unknown — check Laptop B");
          expect((error as Error).cause).toBeInstanceOf(PeerProtocolError);
        } else {
          expect(error).toBeInstanceOf(PeerProtocolError);
        }
        link.a.close(0, "done");
      }
    });

  test("a change waits 30 s, then reports the machine to check", async () => {
    const link = createMemoryLink(ID_A, ID_B);
    const clock = createFakeClock();
    let settled = false;
    const pending = requestPermissions(link.a, { repo: "app", id: "worker", allow: "Read" }, "Laptop", clock.setTimer)
      .catch(err => err.message).finally(() => { settled = true; });
    await (await link.b.acceptBi()).readToEnd(4096);
    await Bun.sleep(0);
    clock.advance(29_999);
    await Bun.sleep(0);
    expect(settled).toBe(false);
    clock.advance(1);
    await Bun.sleep(0);
    clock.advance(750);
    expect(await pending).toBe("outcome unknown — check Laptop");
  });
});

test("a new-agent stream without a reply times out at 30 s", async () => {
  const link = createMemoryLink(ID_A, ID_B);
  const clock = createFakeClock();
  const pending = requestNewAgent(link.a, { repo: "app", type: "worker", prompt: "hello" }, clock.setTimer);
  const stream = await link.b.acceptBi();
  expect(decodeText(await stream.readToEnd(4096))).toEqual({ op: "new-agent", repo: "app", type: "worker", prompt: "hello" });
  clock.advance(29_999);
  expect(link.a.closeInfo()).toBeNull();
  clock.advance(1); await Bun.sleep(0); clock.advance(750);
  await expect(pending).rejects.toThrow("timed out after 30 s");
  expect(link.b.closeInfo()).toMatchObject({ byPeer: true, code: 3 });
  link.a.close(0, "done");
});

test.each(["", "bad/id", "agent\u001b[32m", "white space"])("rejects a malformed success id %j as a protocol error", async id => {
  const side = serve({ startAgent: async () => id });
  await expect(requestNewAgent(side.a, { repo: "app", type: "worker", prompt: "hi" }, side.clock.setTimer))
    .rejects.toBeInstanceOf(PeerProtocolError);
  side.a.close(0, "done");
});

describe("trusted new-agent responder", () => {
  const request = { op: "new-agent", repo: "ApP", type: "worker", prompt: "build it" };
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "ib-peer-request-"));
    setUserHome(home);
  });
  afterEach(async () => {
    resetUserHome();
    await rm(home, { recursive: true, force: true });
  });

  function receiver(ok = true) {
    const spawn = mock<RemoteSpawnDeps["newAgent"]>(async () => ({
      ok, stdout: ok ? "agent-123\n" : "", stderr: ok ? "" : "Worktree is dirty", exitCode: ok ? 0 : 1,
    }));
    const notice = mock((_message: string) => {});
    const deps = { listSpawnableTypes: listSpawnableTypeNamesSync, listRepos: async () => [{ name: "app", path: "/local/app" }], newAgent: spawn, notice };
    const side = serve({ startAgent: (req, name) => acceptRemoteAgent(req, name, deps, line => side.logs.push(line)) });
    return { side, spawn, notice, deps };
  }

  test.each([
    ["non-string repo", { repo: 42 }, "Invalid repo registry name"],
    ["path instead of repo name", { repo: "/local/app" }, "Invalid repo registry name"],
    ["parent directory", { repo: ".." }, "Invalid repo registry name"],
    ["NUL in name", { repo: "app\0" }, "Invalid repo registry name"],
    ["non-string type", { type: 42 }, "unknown or not spawnable"],
    ["unregistered repo", { repo: "missing", type: "_all" }, "Repo is not registered"],
    ["unknown type", { type: "absent", prompt: "" }, "unknown or not spawnable"],
    ["layer-only type", { type: "_all" }, "unknown or not spawnable"],
    ["repo coordinator", { type: "repo-coordinator", name: "!" }, "repo-coordinator"],
    ["non-string name", { name: 42 }, "name must be a string"],
    ["invalid name", { name: "../x", prompt: "" }, "agent name may only contain"],
    ["reserved name", { name: "system" }, "reserved name"],
    ["repo name collision", { name: "app" }, "collides with registered repo"],
    ["empty prompt", { prompt: "  " }, "non-empty text"],
    ["non-text prompt", { prompt: 17 }, "non-empty text"],
    ["non-boolean autoRetire", { autoRetire: "yes" }, "autoRetire must be a boolean"],
    ["null autoRetire", { autoRetire: null }, "autoRetire must be a boolean"],
  ] as const)("refuses %s before spawning", async (_, overrides, reason) => {
    const { side, spawn, notice } = receiver();
    const reply = decodeText(await rawRequest(side.a, encode({ ...request, ...overrides })));
    expect(reply).toEqual({ op: "error", reason: expect.stringContaining(reason) });
    expect(spawn).not.toHaveBeenCalled();
    expect(notice).not.toHaveBeenCalled();
    side.a.close(0, "done");
  });

  test("refuses a peer removed after its new-agent stream was accepted", async () => {
    const { side, spawn } = receiver();
    const stream = await side.a.openBi();
    await waitFor(() => side.checks() === 2);
    side.peers.clear();
    await stream.writeAll(encode(request));
    await stream.finish();
    await expect(stream.readToEnd(4096)).rejects.toThrow();
    expect(side.a.closeInfo()).toMatchObject({ byPeer: true, code: PEER_CLOSE.notPeer });
    expect(spawn).not.toHaveBeenCalled();
  });

  test("matches a dotted stored name and starts only at the registered path", async () => {
    const { side, spawn, deps } = receiver();
    spyOn(deps, "listRepos").mockResolvedValue([{ name: "milestonemade.com", path: "/local/site" }]);
    const reply = decodeText(await rawRequest(side.a, encode({ ...request, repo: "MilestoneMade.com", path: "/other" })));
    expect(reply).toEqual({ ok: true, id: "agent-123" });
    expect(spawn.mock.calls).toEqual([["/local/site", request.prompt, { type: request.type, name: undefined }]]);
    side.a.close(0, "done");
  });

  test.each([true, false])("passes a scheduled start's autoRetire %p through to newAgent", async autoRetire => {
    const { side, spawn } = receiver();
    const id = await requestNewAgent(side.a, { repo: "app", type: "worker", prompt: "build it", autoRetire }, side.clock.setTimer);
    expect(id).toBe("agent-123");
    expect(spawn.mock.calls).toStrictEqual([["/local/app", "build it", { type: "worker", name: undefined, autoRetire }]]);
    side.a.close(0, "done");
  });

  test("a start without autoRetire passes none to newAgent", async () => {
    const { side, spawn } = receiver();
    await requestNewAgent(side.a, { repo: "app", type: "worker", prompt: "build it" }, side.clock.setTimer);
    expect(spawn.mock.calls).toStrictEqual([["/local/app", "build it", { type: "worker", name: undefined }]]);
    side.a.close(0, "done");
  });

  test("rejects a system coordinator even when the local layer is spawnable", async () => {
    await Bun.write(join(home, ".itsybitsy", "agent-types", "system-coordinator.md"), "---\nspawnable: true\n---\n");
    const { side, spawn } = receiver();
    const reply = decodeText(await rawRequest(side.a, encode({ ...request, type: SYSTEM_COORDINATOR_TYPE })));
    expect(reply).toEqual({ op: "error", reason: "Cannot start a system-coordinator remotely" });
    expect(spawn).not.toHaveBeenCalled();
    side.a.close(0, "done");
  });

  test("revocation during registry lookup prevents the spawn", async () => {
    const { side, deps, spawn } = receiver();
    const registry = Promise.withResolvers<Awaited<ReturnType<typeof deps.listRepos>>>();
    const lookup = spyOn(deps, "listRepos").mockReturnValue(registry.promise);
    const reply = rawRequest(side.a, encode(request));
    await waitFor(() => lookup.mock.calls.length === 1);
    side.peers.clear();
    registry.resolve([{ name: "app", path: "/app" }]);
    expect(decodeText(await reply)).toEqual({ op: "error", reason: "Machine is no longer paired" });
    expect(spawn).not.toHaveBeenCalled();
    side.a.close(0, "done");
  });

  test("validates the prompt cap in bytes", async () => {
    const { side, deps, spawn } = receiver();
    await expect(acceptRemoteAgent({ ...request, prompt: "é".repeat(131073) }, async () => "Alice", deps, () => {})).rejects.toThrow("256 KB");
    expect(spawn).not.toHaveBeenCalled();
    side.a.close(0, "done");
  });

  test("polls while spawn is pending and returns an uncertain outcome at the responder deadline", async () => {
    const { side, spawn } = receiver();
    spawn.mockImplementation(() => new Promise(() => {}));
    const pending = rawRequest(side.a, encode(request));
    await waitFor(() => spawn.mock.calls.length === 1);
    expect(await requestAgents(side.a)).toEqual({ coordinator: null, repos: [], agents: [], questions: [] });
    side.clock.advance(25_000);
    expect(decodeText(await pending)).toEqual({ op: "error", reason: expect.stringContaining("outcome unknown") });
    expect(await requestAgents(side.a)).toEqual({ coordinator: null, repos: [], agents: [], questions: [] });
    side.a.close(0, "done");
  });

  test("a throwing spawn gets an error reply and leaves the connection usable", async () => {
    const { side, spawn } = receiver();
    spawn.mockRejectedValue(new Error("spawn failed"));
    expect(decodeText(await rawRequest(side.a, encode(request)))).toEqual({ op: "error", reason: "spawn failed" });
    expect(await requestAgents(side.a)).toEqual({ coordinator: null, repos: [], agents: [], questions: [] });
    side.a.close(0, "done");
  });

  test("a long valid id is returned intact and bounded in the receiving notice", async () => {
    const { side, spawn, notice } = receiver();
    const id = "w".repeat(256);
    spawn.mockResolvedValue({ ok: true, exitCode: 0, stdout: id, stderr: "" });
    expect(await requestNewAgent(side.a, request, side.clock.setTimer)).toBe(id);
    expect(notice.mock.calls[0]?.[0]).toBe(`Alice started agent ${"w".repeat(79)}… in app`);
    side.a.close(0, "done");
  });

  test("returns spawn failures with one log entry and no success notice", async () => {
    const { side, notice } = receiver(false);
    expect(decodeText(await rawRequest(side.a, encode(request)))).toEqual({ op: "error", reason: "Worktree is dirty" });
    expect(side.logs.filter(line => line.includes("Worktree is dirty"))).toHaveLength(1);
    expect(notice).not.toHaveBeenCalled();
    side.a.close(0, "done");
  });

  test("matches a mixed-case registry name, passes only type and name, and announces the id", async () => {
    const { side, spawn, notice } = receiver();
    const prompt = "a".repeat(5000);
    const reply = decodeText(await rawRequest(side.a, encode({ ...request, name: "builder", prompt, model: "other", permissions: ["all"] })));
    expect(reply).toEqual({ ok: true, id: "agent-123" });
    expect(spawn.mock.calls).toEqual([["/local/app", prompt, { type: "worker", name: "builder" }]]);
    const message = "Alice started agent agent-123 in app";
    expect(notice.mock.calls).toEqual([[message]]);
    expect(side.logs.filter(line => line === message)).toHaveLength(1);
    side.a.close(0, "done");
  });
});

describe("agent-pane", () => {
  const target = { op: "agent-pane", repo: "App", id: "reader" } as const;

  test("resolves the registered repo and exact id, then returns sanitized text and state", async () => {
    const agent = fullAgent("reader", { tmux_session: "receiver-session" });
    const other = { ...agent, repoRegistryName: "another", meta: { ...agent.meta, tmux_session: "other-session" } };
    const capture = mock(() => makeSpawnResult(0, "0\n\x1b[31mready\x1b[0m"));
    paneCapture.set(capture);
    const side = serve({ captureAgent: (repo, id, lines) => captureAgentPane([other, agent], repo, id, lines) });
    try {
      expect(await requestPane(side.a, target, 701)).toEqual({ text: "ready", state: "running" });
      expect(capture).toHaveBeenCalledWith(["tmux", "display-message", "-p", "-t", "=receiver-session:", "#{pane_dead}",
        ";", "capture-pane", "-t", "=receiver-session:", "-p", "-e", "-J", "-S", "-701", "-E", "-"], expect.anything());
      await expect(requestPane(side.a, { ...target, id: "missing" }, 200)).rejects.toThrow("Agent not found");
      await expect(requestPane(side.a, { ...target, repo: "elsewhere" }, 200)).rejects.toThrow("Agent not found");
      expect(capture).toHaveBeenCalledTimes(1);
      // No live session is a reply, not an error: the viewer shows the local no-session panel.
      capture.mockReturnValueOnce(makeSpawnResult(1, "", "can't find session"));
      expect(await requestPane(side.a, target, 200)).toEqual({ text: null, state: "running" });
      capture.mockReturnValueOnce(makeSpawnResult(0, "1\ndead pane"));
      expect(await requestPane(side.a, target, 200)).toEqual({ text: null, state: "running" });
    } finally {
      paneCapture.reset();
      side.a.close(0, "done");
    }
  });

  test("an agent without a live session replies with a null text and its detected state", async () => {
    const stopped: Agent = { ...fullAgent("reader", { tmux_session: "" }), state: "stopped" };
    const capture = mock(() => makeSpawnResult(0, "0\nunused"));
    paneCapture.set(capture);
    const side = serve({ captureAgent: (repo, id, lines) => captureAgentPane([stopped], repo, id, lines) });
    try {
      expect(decodeText(await rawRequest(side.a, encode({ ...target, lines: 200 })))).toEqual({ op: "agent-pane", state: "stopped", text: null });
      expect(await requestPane(side.a, target, 200)).toEqual({ text: null, state: "stopped" });
      // No session in the metadata: nothing is captured.
      expect(capture).not.toHaveBeenCalled();
    } finally {
      paneCapture.reset();
      side.a.close(0, "done");
    }
  });

  test.each([
    ["a null text on a coordinator reply", { op: "coordinator-pane" }, { op: "coordinator-pane", state: "running", text: null }],
    ["an agent reply without its text key", target, { op: "agent-pane", state: "running" }],
    ["an agent reply with a numeric text", target, { op: "agent-pane", state: "running", text: 0 }],
  ] as const)("the dialer refuses %s", async (_name, requested, reply) => {
    const link = createMemoryLink(ID_A, ID_B);
    const responder = (async () => {
      const stream = await link.b.acceptBi();
      await stream.readToEnd(PEER_MAX_REQUEST_BYTES);
      await stream.writeAll(encode(reply));
      await stream.finish();
    })();
    await expect(requestPane(link.a, requested, 200)).rejects.toThrow(new PeerProtocolError(`malformed ${requested.op} reply`));
    await responder;
    link.a.close(PEER_CLOSE.done, "done");
  });

  test("the responder answers a coordinator provider's null text, or any text that is not a string, with an error reply", async () => {
    // The providers' types rule these out; the responder checks the shape itself.
    const captureCoordinator = mock(async (_lines: number) => ({ state: "running", text: null }) as unknown as { state: string; text: string });
    const captureAgent = mock(async (_repo: string, _id: string, _lines: number) => ({ state: "running", text: 42 }) as unknown as PeerPane);
    const side = serve({ captureCoordinator, captureAgent });
    try {
      expect(decodeText(await rawRequest(side.a, encode({ op: "coordinator-pane", lines: 200 }))))
        .toEqual({ op: "error", reason: "Coordinator capture failed" });
      await expect(requestPane(side.a, { op: "coordinator-pane" }, 200)).rejects.toThrow("Coordinator capture failed");
      expect(decodeText(await rawRequest(side.a, encode({ ...target, lines: 200 }))))
        .toEqual({ op: "error", reason: "Agent capture failed" });
      expect(captureCoordinator).toHaveBeenCalledTimes(2);
      expect(captureAgent).toHaveBeenCalledTimes(1);
    } finally { side.a.close(0, "done"); }
  });

  test.each([[-1, 200], [813, 813], [5001, 5000]])("clamps both incoming pane requests at %i lines", async (lines, expected) => {
    const pane = { state: "idle", text: "output" };
    const captureAgent = mock(async (_repo: string, _id: string, _lines: number) => pane);
    const captureCoordinator = mock(async (_lines: number) => pane);
    const side = serve({ captureAgent, captureCoordinator });
    try {
      for (const requested of [target, { op: "coordinator-pane" }]) {
        expect(decodeText(await rawRequest(side.a, encode({ ...requested, lines })))).toEqual({ op: requested.op, ...pane });
      }
      expect(captureAgent.mock.calls).toEqual([["App", "reader", expected]]);
      expect(captureCoordinator.mock.calls).toEqual([[expected]]);
    } finally { side.a.close(0, "done"); }
  });
});

describe("agent-prompt", () => {
  test("reads the registered agent's prompt.txt, else meta.prompt; the dialer keeps line breaks and drops control characters", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ib-peer-prompt-"));
    const agent = { ...fullAgent("reader"), storageDir: dir };
    const other = { ...fullAgent("reader"), repoRegistryName: "another", storageDir: join(dir, "other") };
    const system = { ...fullAgent("system", { agentType: SYSTEM_COORDINATOR_TYPE }), storageDir: dir };
    const side = serve({ readPrompt: (repo, id) => readAgentPromptText([other, system, agent], repo, id) });
    try {
      // No prompt.txt: meta.prompt, as the local pane falls back.
      expect(await requestAgentPrompt(side.a, "App", "reader")).toBe("SECRET PROMPT");
      await Bun.write(join(dir, "prompt.txt"), "line 1\r\n\tline\x1b[31m 2‮");
      expect(await requestAgentPrompt(side.a, "App", "reader")).toBe("line 1\n   line[31m 2");
      for (const [repo, id] of [["App", "missing"], ["elsewhere", "reader"], ["App", "system"]]) {
        await expect(requestAgentPrompt(side.a, repo!, id!)).rejects.toThrow(new PeerErrorReply("Agent not found"));
      }
    } finally {
      side.a.close(0, "done");
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("refuses a malformed request, an install without the reader, and a prompt over the reply cap", async () => {
    const side = serve({ readPrompt: async () => "x".repeat(PEER_MAX_REPLY_BYTES) });
    const bare = serve();
    try {
      expect(decodeText(await rawRequest(side.a, encode({ op: "agent-prompt", repo: "App" })))).toEqual({ op: "error", reason: "Expected repo and agent id" });
      await expect(requestAgentPrompt(side.a, "App", "reader")).rejects.toThrow(new PeerErrorReply(`The prompt is over ${PEER_MAX_REPLY_BYTES} bytes`));
      await expect(requestAgentPrompt(bare.a, "App", "reader")).rejects.toThrow(new PeerErrorReply("Remote prompts are unavailable"));
    } finally {
      side.a.close(0, "done");
      bare.a.close(0, "done");
    }
  });

  test("a peer removed while its prompt is read gets no prompt, only the not-a-peer close", async () => {
    const read = Promise.withResolvers<string>();
    let started = false;
    const side = serve({ readPrompt: () => { started = true; return read.promise; } });
    const reply = requestAgentPrompt(side.a, "App", "reader");
    await waitFor(() => started);
    side.peers.delete(ID_A);
    read.resolve("the prompt");
    await expect(reply).rejects.toThrow();
    expect(side.a.closeInfo()).toEqual({ byPeer: true, code: PEER_CLOSE.notPeer, reason: "not a peer" });
  });
});

describe("coordinator-pane", () => {
  const text = "\x1b[31mred\x1b[0m\t\x1b]8;;file:/private\x07label\x1b]8;;\x07\x07\u009b\r\n\x1b]8;;https://example.com\x07site\x1b]8;;\x07";
  const pane = { state: "running", text };
  test("serves only its own sanitized capture and logs the first read across connections", async () => {
    const captureCoordinator = mock(async (_lines: number) => pane);
    const paneReaders = new Set<string>();
    const sides = [serve({ captureCoordinator, paneReaders }), serve({ captureCoordinator, paneReaders })];
    for (const side of sides) {
      const reply = decodeText(await rawRequest(side.a, encode({ op: "coordinator-pane", session: "other" })));
      expect(reply).toEqual({ op: "coordinator-pane", state: "running", text: "red   label\n\x1b]8;;https://example.com\x07site\x1b]8;;\x07" });
      side.a.close(0, "done");
    }
    expect(sides.flatMap(side => side.logs).filter(line => line.includes("read the system coordinator pane"))).toHaveLength(1);
    expect(captureCoordinator.mock.calls).toEqual([[200], [200]]);
  });

  test("audits each peer once after a successful finish, including a failed first delivery", async () => {
    const paneReaders = new Set<string>();
    const options = { paneReaders, captureCoordinator: async () => pane };
    const failed = serve(options);
    const accept = failed.b.acceptBi.bind(failed.b);
    const finishing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    spyOn(failed.b, "acceptBi").mockImplementationOnce(async () => {
      const stream = await accept();
      stream.finish = async () => {
        finishing.resolve();
        await release.promise;
        failed.b.close(0, "delivery failed");
        throw new Error("finish failed");
      };
      return stream;
    });
    const read = requestPane(failed.a, { op: "coordinator-pane" }, 200);
    await finishing.promise;
    expect(paneReaders.size).toBe(0);
    release.resolve();
    await expect(read).rejects.toThrow();
    expect(failed.logs.filter(line => line.includes("read the system coordinator pane"))).toBeEmpty();
    const deliveries = [];
    for (const readerId of [ID_A, "cd".repeat(32), ID_A, "cd".repeat(32)]) {
      const side = serve({ ...options, readerId });
      await requestPane(side.a, { op: "coordinator-pane" }, 200);
      side.a.close(0, "done");
      await side.done;
      deliveries.push(...side.logs.filter(line => line.includes("read the system coordinator pane")));
    }
    expect(deliveries).toEqual([ID_A, "cd".repeat(32)].map(id =>
      `peer link: Alice (${id.slice(0, 10)}) read the system coordinator pane`));
  });

  test("returns an error when there is no coordinator", async () => {
    const side = serve({ captureCoordinator: async () => null });
    await expect(requestPane(side.a, { op: "coordinator-pane" }, 200)).rejects.toThrow("No system coordinator");
    expect(side.logs.join(" ")).not.toContain("read the system coordinator pane");
    side.a.close(0, "done");
  });

  test.each(["resolve", "reject"])("refuses a removed reader when its pending capture will %s", async outcome => {
    const pending = Promise.withResolvers<typeof pane>();
    const captureCoordinator = mock(() => pending.promise);
    const refused = serve({ peers: new Set(), captureCoordinator });
    await expect(requestPane(refused.a, { op: "coordinator-pane" }, 200)).rejects.toThrow();
    expect(captureCoordinator).not.toHaveBeenCalled();
    const side = serve({ captureCoordinator });
    const read = requestPane(side.a, { op: "coordinator-pane" }, 200);
    await waitFor(() => captureCoordinator.mock.calls.length === 1);
    side.peers.clear();
    if (outcome === "resolve") pending.resolve(pane);
    else pending.reject(new Error("capture failed"));
    await expect(read).rejects.toThrow();
    expect(side.a.closeInfo()).toMatchObject({ code: PEER_CLOSE.notPeer });
    expect(side.logs.join(" ")).not.toContain("read the system coordinator pane");
  });

  test("dialer filters an untrusted raw reply before rendering", async () => {
    const { a, b } = createMemoryLink(ID_A, ID_B);
    const read = requestPane(a, { op: "coordinator-pane" }, 200);
    const stream = await b.acceptBi();
    await stream.readToEnd(PEER_MAX_REQUEST_BYTES);
    const link = "\x1b]8;;https://example.org\x07site\x1b]8;;\x07";
    const unsafe = "\x1b]0;window title\x07\x1b[12;9Hhello\x1b]8;;file:///private\x07 label\x1b]8;;\x07 " + link;
    await stream.writeAll(encode({ op: "coordinator-pane", state: "running", text: unsafe }));
    await stream.finish();
    expect(await read).toEqual({ state: "running", text: "hello label " + link });
    a.close(0, "done");
  });

  test("drops the entire four-byte code point when only two of its bytes fit", async () => {
    const envelope = { op: "coordinator-pane", state: "running", text: "" };
    const suffix = "a".repeat(PEER_MAX_REPLY_BYTES - encode(envelope).length - 2);
    const side = serve({ captureCoordinator: async () => ({ state: "running", text: "🔥" + suffix }) });
    const bytes = await rawRequest(side.a, encode({ op: envelope.op }));
    const reply = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes as Uint8Array));
    expect(reply.text).toBe(suffix);
    side.a.close(0, "done");
  });

  for (const separator of ["\n", ""]) {
    test(`caps JSON bytes and keeps the newest text with separator ${JSON.stringify(separator)}`, async () => {
      const text = "oldest" + ('🔥"\\' + separator).repeat(150_000) + "newest\n\n";
      const side = serve({ captureCoordinator: async () => ({ state: "running", text }) });
      const bytes = await rawRequest(side.a, encode({ op: "coordinator-pane" }));
      expect(bytes).toBeInstanceOf(Uint8Array);
      expect((bytes as Uint8Array).length).toBeLessThanOrEqual(PEER_MAX_REPLY_BYTES);
      const reply = decodeText(bytes);
      expect(reply.text.endsWith("newest\n\n")).toBe(true);
      expect(reply.text).not.toContain("oldest");
      expect(text.endsWith(reply.text)).toBe(true);
      side.a.close(0, "done");
    });
  }
});


test("a lost send acknowledgement reports uncertainty and never opens another stream", async () => {
  const { requestSend } = await import("./peer-link");
  const { a, b } = createMemoryLink("sender", "receiver");
  const clock = createFakeClock();
  const header = { op: "send", id: crypto.randomUUID(), from: { kind: "user" }, target: { kind: "system" }, files: [], message: "hi" } as const;
  const opens = spyOn(a, "openBi");
  const sent = requestSend(a, { ...header, files: [] }, clock.setTimer);
  const incoming = await b.acceptBi();
  await incoming.readToEnd(4096);
  await Bun.sleep(0);
  clock.advance(60_000); await Bun.sleep(0); clock.advance(750);
  await expect(sent).rejects.toThrow("outcome unknown — check the agent");
  expect(opens).toHaveBeenCalledTimes(1);
  expect(clock.pending()).toBe(0);
  expect(b.closeInfo()).toMatchObject({ byPeer: true, code: 3 });
  a.close(0, "done");
});

test("acknowledgement progress keeps a send alive beyond sixty seconds", async () => {
  const { requestSend } = await import("./peer-link");
  const { textHeader } = await import("./peer-outbox");
  const { a, b } = createMemoryLink("sender", "receiver");
  const clock = createFakeClock();
  const header = textHeader({ kind: "system" }, "hello", { kind: "user" });
  const sent = requestSend(a, header, clock.setTimer);
  try {
    const stream = await b.acceptBi();
    await stream.readToEnd(4096);
    const reply = encode({ ok: true, id: header.id });
    for (const part of [reply.subarray(0, 4), reply.subarray(4)]) {
      await Bun.sleep(0);
      clock.advance(40_000);
      await stream.writeAll(part);
    }
    await stream.finish();
    expect(await sent).toBe(header.id);
    expect(clock.pending()).toBe(0);
  } finally { a.close(0, "done"); }
});

test.each(["writeAll", "finish"] as const)("new-agent reads a busy reply after %s rejects", async op => {
  const { a, b } = createMemoryLink("client", "server");
  const client = await a.openBi();
  a.openBi = async () => client;
  const server = await b.acceptBi();
  client[op] = async () => { throw Error("request half stopped"); };
  try {
    await server.writeAll(encode({ op: "error", reason: "busy, try again" }));
    await server.finish();
    await expect(requestNewAgent(a, { repo: "app", prompt: "x", type: "worker" }, createFakeClock().setTimer)).rejects.toThrow("busy, try again");
    expect(a.closeInfo()).toBeNull();
  } finally { a.close(0, "done"); }
});

test("a flow-controlled write surfaces a finished refusal before cancellation", async () => {
  const { requestSend } = await import("./peer-link");
  const { textHeader } = await import("./peer-outbox");
  const { a, b } = createMemoryLink("client", "server");
  const clock = createFakeClock();
  const writing = Promise.withResolvers<void>();
  const stream = await a.openBi();
  a.openBi = async () => stream;
  stream.write = async () => { writing.resolve(); await a.closed(); throw Error("closed"); };
  const cancelled = spyOn(stream, "resetSending");
  try {
    const result = requestSend(a, textHeader({ kind: "system" }, "hi", { kind: "user" }), clock.setTimer).catch(err => err);
    const peer = await b.acceptBi();
    await writing.promise;
    await peer.writeAll(encode({ op: "error", reason: "busy, try again" }));
    await peer.finish();
    clock.advance(60_000);
    expect((await result).message).toBe("busy, try again");
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(a.closeInfo()).toBeNull();
  } finally { a.close(0, "done"); }
});

test.each([true, false])("the original read observes the whole writer grace (late refusal=%s)", async refused => {
  const { a, b } = createMemoryLink("client", "server");
  const clock = createFakeClock();
  const stream = await a.openBi(); a.openBi = async () => stream;
  const pending = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  const reading = spyOn(stream, "readToEnd");
  stream.writeAll = async () => { entered.resolve(); await pending.promise; };
  const peer = await b.acceptBi();
  try {
    const outcome = requestNewAgent(a, { repo: "repo", type: "worker", prompt: "hi" }, clock.setTimer).catch(err => err);
    await entered.promise;
    clock.advance(30_000); await Bun.sleep(0);
    clock.advance(400); pending.resolve();
    if (refused) {
      await peer.writeAll(encode({ op: "error", reason: "late refusal" })); await peer.finish();
      expect((await outcome).message).toContain("late refusal"); expect(a.closeInfo()).toBeNull();
    } else {
      clock.advance(350); expect((await outcome).message).toContain("timed out");
      expect(b.closeInfo()).toMatchObject({ byPeer: true, code: 3 });
    }
    expect(reading).toHaveBeenCalledTimes(1);
  } finally { pending.resolve(); a.close(0, "done"); }
});

test("each partial header write reports a milestone with zero body bytes", async () => {
  const { requestSend } = await import("./peer-link");
  const { a, b } = createMemoryLink("sender", "receiver");
  const open = a.openBi.bind(a);
  let writes = 0;
  spyOn(a, "openBi").mockImplementation(async () => {
    const stream = await open(), write = stream.write.bind(stream);
    stream.write = chunk => { writes++; return write(chunk.subarray(0, 16)); };
    return stream;
  });
  const header = { op: "send", id: crypto.randomUUID(), from: { kind: "user" }, target: { kind: "system" }, message: "hello" } as const;
  const progress: number[] = [];
  const sent = requestSend(a, { ...header, files: [] }, createFakeClock().setTimer, { onProgress: bytes => progress.push(bytes) });
  const peer = await b.acceptBi();
  await peer.readToEnd(4096);
  expect(writes).toBeGreaterThan(1);
  expect(progress).toEqual(Array(writes).fill(0));
  await peer.writeAll(encode({ ok: true, id: header.id }));
  await peer.finish();
  expect(await sent).toBe(header.id);
  a.close(0, "done");
});

test.each(["send", "new-agent"])("a %s request reports onSent once its FIN is written, before the reply", async op => {
  const { requestSend, requestNewAgent } = await import("./peer-link");
  const { a, b } = createMemoryLink("sender", "receiver");
  const events: string[] = [];
  const open = a.openBi.bind(a);
  spyOn(a, "openBi").mockImplementation(async () => {
    const stream = await open(), finish = stream.finish.bind(stream);
    stream.finish = async () => { await finish(); events.push("fin"); };
    return stream;
  });
  const transfer = { onSent: () => events.push("sent") };
  const id = crypto.randomUUID();
  const request = op === "send"
    ? requestSend(a, { op: "send", id, from: { kind: "user" }, target: { kind: "system" }, message: "hello", files: [] }, createFakeClock().setTimer, transfer)
    : requestNewAgent(a, { repo: "repo", type: "worker", prompt: "hi" }, createFakeClock().setTimer, transfer);
  const replied = request.then(() => events.push("reply"));
  const peer = await b.acceptBi();
  await peer.readToEnd(4096);
  await peer.writeAll(encode(op === "send" ? { ok: true, id } : { ok: true, id: "builder" }));
  await peer.finish();
  await replied;
  expect(events).toEqual(["fin", "sent", "reply"]);
  a.close(0, "done");
});

test("only a request carrying attachment bodies lowers its stream's send priority, before its first write", async () => {
  const { requestSend, ATTACHMENT_BODY_PRIORITY } = await import("./peer-link");
  const { textHeader } = await import("./peer-outbox");
  const rig = serve();
  const filesDir = await mkdtemp(join(tmpdir(), "ib-priority-"));
  const open = rig.a.openBi.bind(rig.a);
  const streams: Array<{ stream: MemoryStream; calls: string[] }> = [];
  spyOn(rig.a, "openBi").mockImplementation(async () => {
    const stream = await open() as MemoryStream, calls: string[] = [];
    streams.push({ stream, calls });
    const setPriority = stream.setPriority.bind(stream), write = stream.write.bind(stream), writeAll = stream.writeAll.bind(stream);
    stream.setPriority = priority => { calls.push(`priority ${priority}`); return setPriority(priority); };
    stream.write = bytes => { calls.push("write"); return write(bytes); };
    stream.writeAll = bytes => { calls.push("write"); return writeAll(bytes); };
    return stream;
  });
  try {
    await Bun.write(join(filesDir, "0"), "abc");
    const files = [{ name: "a.txt", size: 3, sha256: new Bun.CryptoHasher("sha256").update("abc").digest("hex"), spellings: ["./a.txt"] }];
    await requestAgents(rig.a, rig.clock.setTimer);
    await expect(requestSend(rig.a, { ...textHeader({ kind: "system" }, "read ./a.txt", { kind: "user" }), files }, rig.clock.setTimer, { filesDir })).rejects.toThrow();
    await expect(requestNewAgent(rig.a, { repo: "app", type: "worker", prompt: "read ./a.txt", files }, rig.clock.setTimer, { filesDir })).rejects.toThrow();
    await expect(requestSend(rig.a, textHeader({ kind: "system" }, "text only", { kind: "user" }), rig.clock.setTimer)).rejects.toThrow("Remote sends are unavailable");
    await expect(requestPane(rig.a, { op: "coordinator-pane" }, 200, rig.clock.setTimer)).rejects.toThrow("No system coordinator");
    expect(ATTACHMENT_BODY_PRIORITY).toBeLessThan(0);
    expect(streams.map(({ stream }) => stream.priority)).toEqual([0, ATTACHMENT_BODY_PRIORITY, ATTACHMENT_BODY_PRIORITY, 0, 0]);
    // Set before any byte of the framed requests is written; never touched on the others.
    expect(streams.map(({ calls }) => calls[0])).toEqual(["write", `priority ${ATTACHMENT_BODY_PRIORITY}`, `priority ${ATTACHMENT_BODY_PRIORITY}`, "write", "write"]);
  } finally {
    rig.a.close(0, "done");
    await rm(filesDir, { recursive: true, force: true });
  }
});

test("a client that exits while openBi is pending writes nothing and resets", async () => {
  const { requestSend } = await import("./peer-link");
  const { a, b } = createMemoryLink("sender", "receiver");
  const clock = createFakeClock(), opened = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const open = a.openBi.bind(a);
  let alive = true, writes = 0, resets = 0;
  spyOn(a, "openBi").mockImplementation(async () => {
    const stream = await open(), reset = stream.resetSending.bind(stream);
    stream.write = async bytes => { writes++; return bytes.length; };
    stream.resetSending = async () => { resets++; return reset(); };
    opened.resolve(); await release.promise; return stream;
  });
  const send = requestSend(a, { op: "send", id: crypto.randomUUID(), target: { kind: "system" },
    from: { kind: "user" }, message: "hi", files: [] }, clock.setTimer, {
      verifyClient() { if (!alive) throw Error("sender exited"); },
    }).catch(err => err);
  const remote = await b.acceptBi();
  await opened.promise; alive = false; release.resolve();
  await waitFor(() => resets === 1);
  await remote.finish();
  expect(String(await send)).toContain("sender exited");
  expect(writes).toBe(0);
  a.close(0, "done");
});

// Phase 3 of docs/plans/local-remote-agent-sharing-plan.md: each agent entry
// carries the host's icon and a one-line excerpt of its summary or prompt.
describe("icon and summary in the agents reply", () => {
  const entry = (extra: Record<string, unknown>) =>
    ({ id: "a", repoName: "app", repoRegistryName: "app", repoPath: "/r", state: "running", createdEpoch: 0, icon: "⚙", summary: "", sandbox: "disabled" as const, ...extra });
  const decodeOne = (extra: Record<string, unknown>) =>
    decodeAgentsReply(encode({ op: "agents", coordinator: null, questions: [], repos: [], agents: [entry(extra)] })).agents[0]!;

  test("the excerpt is the summary, else the prompt, on one line and at most 160 characters", () => {
    expect(REMOTE_SUMMARY_MAX_CHARS).toBe(160);
    expect(summaryExcerpt({ summary: "Builds\nthe parser", prompt: "SECRET" })).toBe("Builds the parser");
    expect(summaryExcerpt({ prompt: "Fix\nthe bug" })).toBe("Fix the bug");
    // An empty summary is still the summary, as on the local row.
    expect(summaryExcerpt({ summary: "", prompt: "SECRET" })).toBe("");
    expect(summaryExcerpt({ prompt: "x".repeat(160) })).toBe("x".repeat(160));
    expect(summaryExcerpt({ prompt: "x".repeat(161) })).toBe(`${"x".repeat(159)}…`);
    expect(summaryExcerpt({ prompt: `${"x".repeat(158)}\n\nSECRET` })).toBe(`${"x".repeat(158)} …`);
    // A character is a code point: an astral one counts once and is never split.
    expect(summaryExcerpt({ prompt: "😀".repeat(160) })).toBe("😀".repeat(160));
    expect(summaryExcerpt({ prompt: "😀".repeat(161) })).toBe(`${"😀".repeat(159)}…`);
    expect(summaryExcerpt({ prompt: `${"x".repeat(158)}😀😀😀` })).toBe(`${"x".repeat(158)}😀…`);
    expect(summaryExcerpt({ prompt: "y".repeat(5_000_000) })).toHaveLength(160);
  });

  test("toRemoteAgents sends the icon the host's own row shows", () => {
    const icon = (meta: Partial<Agent["meta"]>) => {
      const agent = makeAgent({ id: "a", repoName: "app", repoRegistryName: "app", repoPath: "/repos/app", state: "running" });
      Object.assign(agent.meta, meta);
      return toRemoteAgents([agent])[0]!.icon;
    };
    expect(icon({})).toBe("◆");
    expect(icon({ worker: true })).toBe("⚙");
    expect(icon({ agentIcon: "🔬", worker: true })).toBe("🔬");
  });

  test("icon and summary are required strings: missing, null or another type fails the reply", () => {
    expect(decodeOne({}).icon).toBe("⚙");
    for (const bad of [{ icon: undefined }, { icon: null }, { icon: 1 }, { summary: undefined }, { summary: null }, { summary: ["x"] }]) {
      expect(() => decodeOne(bad)).toThrow(new PeerProtocolError("agent 0 in the reply is malformed"));
    }
  });

  test("a received icon is sanitized, then cut to two cells as the tree measures them", () => {
    for (const [sent, received] of [
      ["⚙", "⚙"], ["🤖", "🤖"], ["ab", "ab"], ["abc", "ab"], ["🤖x", "🤖"], ["a🤖", "a"], ["日本", "日"],
      ["‮⚙​", "⚙"], ["\x1b[31m⚙", "[3"], ["\n", ""],
      // One grapheme the tree measures at 51 cells: nothing of it fits.
      [`ｶ${"ﾞ".repeat(50)}`, ""],
    ]) {
      const icon = decodeOne({ icon: sent }).icon;
      expect(icon).toBe(received!);
      expect(visibleWidth(icon)).toBeLessThanOrEqual(2);
    }
  });

  test("a received summary is one line, its control characters spaces and format characters dropped, cut to 160 characters", () => {
    expect(decodeOne({ summary: "a\nb\tc\x1b[31md" }).summary).toBe("a b c [31md");
    expect(decodeOne({ summary: "bi‮di​" }).summary).toBe("bidi");
    expect(decodeOne({ summary: "z".repeat(500) }).summary).toBe(`${"z".repeat(159)}…`);
    expect(decodeOne({ summary: `${"​".repeat(500)}ok` }).summary).toBe("ok");
  });

  test("the 1 MB cap with many agents at the maximum sizes: as many as fit go out whole, more is the error reply", () => {
    // 4-byte characters, and characters JSON escapes in 6 bytes: the most an excerpt can cost.
    for (const prompt of ["😀".repeat(1_000), "\u0001".repeat(1_000)]) {
      const snapshot = (count: number): PeerSnapshot => ({
        coordinator: null, repos: [], questions: [],
        agents: toRemoteAgents(Array.from({ length: count }, (_, i) => {
          const agent = makeAgent({ id: `agent-${String(i).padStart(5, "0")}`, repoName: "app", repoRegistryName: "app", repoPath: "/repos/app", state: "running" });
          agent.meta.prompt = prompt;
          agent.meta.created_epoch = 1_700_000_000;
          // An unknown CLI: the longest Sandbox text.
          agent.meta.model = "bogus:model";
          // Path lists cost the snapshot nothing: they cross only in the selected agent's agent-probe reply.
          agent.meta.paths = { allowRead: [prompt, prompt], allowWrite: [prompt], deny: [prompt] };
          return agent;
        })),
      });
      const one = snapshot(1).agents[0]!;
      expect(Array.from(one.summary)).toHaveLength(REMOTE_SUMMARY_MAX_CHARS);
      expect(one.sandbox).toBe("unavailable (unknown CLI)");
      // Every entry encodes to the same size, so this many fit with room for the envelope.
      const fits = Math.floor((PEER_MAX_REPLY_BYTES - 256) / (encode(one).length + 1));
      expect(fits).toBeGreaterThan(800);
      const { agents } = decodeAgentsReply(encodeAgentsReply(snapshot(fits)));
      expect(agents).toHaveLength(fits);
      expect(agents.every((agent) => Array.from(agent.summary).length === REMOTE_SUMMARY_MAX_CHARS)).toBe(true);
      expect(agents.every((agent) => agent.sandbox === "unavailable (unknown CLI)")).toBe(true);
      expect(() => decodeAgentsReply(encodeAgentsReply(snapshot(2 * fits)))).toThrow(
        new PeerErrorReply(`the other side reported: the agent list is over ${PEER_MAX_REPLY_BYTES} bytes`),
      );
    }
  });
});

// Phase 9 of docs/plans/local-remote-agent-sharing-plan.md: each agent entry
// carries the host's Sandbox text. Its path lists cross only in the
// agent-probe reply (peer-link-helpers.test.ts).
describe("sandbox in the agents reply", () => {
  const entry = (extra: Record<string, unknown>) =>
    ({ id: "a", repoName: "app", repoRegistryName: "app", repoPath: "/r", state: "running", createdEpoch: 0, icon: "⚙", summary: "", sandbox: "disabled", ...extra });
  const decodeOne = (extra: Record<string, unknown>) =>
    decodeAgentsReply(encode({ op: "agents", coordinator: null, questions: [], repos: [], agents: [entry(extra)] })).agents[0]!;
  const malformed = new PeerProtocolError("agent 0 in the reply is malformed");
  const sent = (meta: Partial<Agent["meta"]>) => {
    const agent = makeAgent({ id: "a", repoName: "app", repoRegistryName: "app", repoPath: "/repos/app", state: "running" });
    Object.assign(agent.meta, meta);
    return decodeAgentsReply(encodeAgentsReply(peerSnapshot([], [agent], [], undefined, new Map()))).agents[0]!;
  };

  test("toRemoteAgents sends the host's own Sandbox text, as its local panel reads it", () => {
    expect(sent({}).sandbox).toBe("enabled");
    expect(sent({ sandbox: { enabled: false, rawAllow: [], domains: [] } }).sandbox).toBe("disabled");
    expect(sent({ model: "bogus:model" }).sandbox).toBe("unavailable (unknown CLI)");
  });

  test("sandbox is required and one of the panel's three texts: anything else fails the reply", () => {
    for (const state of KERNEL_SANDBOX_STATES) expect(decodeOne({ sandbox: state }).sandbox).toBe(state);
    for (const bad of [undefined, null, "", "Enabled", "enabled ", "unavailable", "constructor", "__proto__", 1, true, ["enabled"], { enabled: true }]) {
      expect(() => decodeOne({ sandbox: bad })).toThrow(malformed);
    }
  });

  test("an entry carries no path lists: the host sends none, and the receiver drops any it is sent", () => {
    const agent = sent({ paths: { allowRead: ["/a"], allowWrite: ["/b"], deny: ["/c"] } });
    expect(Object.keys(agent).sort()).toEqual(ALLOWED_KEYS);
    expect(Object.keys(decodeOne({ paths: { allowRead: ["/a"], allowWrite: [], deny: [] } })).sort()).toEqual(ALLOWED_KEYS);
  });
});

test("with no summary, a prompt of 160 characters or fewer crosses whole; a longer one only as its excerpt (SPEC §20.4 Disclosure)", () => {
  const sent = (prompt: string) => {
    const agent = makeAgent({ id: "a", repoName: "app", repoRegistryName: "app", repoPath: "/repos/app", state: "running" });
    agent.meta.prompt = prompt;
    return decodeAgentsReply(encodeAgentsReply(peerSnapshot([], [agent], [], undefined, new Map()))).agents[0]!.summary;
  };
  const short = `Fix the login bug\n${"x".repeat(142)}`;
  expect(Array.from(short)).toHaveLength(160);
  expect(sent(short)).toBe(short.replace("\n", " "));
  const long = `${short}SECRET`;
  expect(sent(long)).toBe(`${short.replace("\n", " ").slice(0, 159)}…`);
  expect(sent(long)).not.toContain("SECRET");
});
