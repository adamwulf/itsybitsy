/**
 * Shared test utilities for itsybitsy tests.
 */

import { basename } from "node:path";
import type { Agent, AgentMeta, FlatEntry } from "./agents";
import type { AgentState } from "./parse-state";
import type { SpawnResult, FetchLike } from "./types";

/** A fixture repo's registry name: its folder's name, as `ib add` names it; `fallback` when there is no path. */
function registryNameOf(repoPath: string, fallback: string): string {
  return basename(repoPath) || fallback;
}

/** Create a test Agent with sensible defaults. All fields can be overridden. */
export function makeAgent(overrides: Partial<Agent> & { id: string }): Agent {
  return {
    repoPath: "/tmp/test",
    repoName: "test",
    // The registry name is the repo folder's name, as `ib add` names it; a
    // different repoName models a nickname.
    repoRegistryName: registryNameOf(overrides.repoPath ?? "/tmp/test", overrides.repoName ?? "test"),
    state: "unknown",
    age: "1m",
    archived: false,
    children: [],
    meta: {
      id: overrides.id,
      session_id: "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
      tmux_session: `tmux-${overrides.id}`,
      prompt: "test prompt",
      manager: null,
      created: "2026-03-05T00:00:00Z",
      created_epoch: Math.floor(Date.now() / 1000) - 60,
      worktree: true,
      worker: false,
      model: "claude:sonnet",
      claude_pid: "12345",
      ...(overrides.meta ?? {}),
    } as AgentMeta,
    ...overrides,
  };
}

/** Create a FlatEntry of kind "agent" for tests */
export function makeFlatAgent(agent: Agent, overrides?: { depth?: number; connector?: string }): Extract<FlatEntry, { kind: "agent" }> {
  return {
    kind: "agent",
    agent,
    depth: overrides?.depth ?? 0,
    connector: overrides?.connector ?? "",
  };
}

/** Create a FlatEntry of kind "repo-header" for tests */
/**
 * A repo header. Its registry name defaults to the folder's name (as `ib add`
 * names a repo), or to repoName with no path; a different repoName models a nickname.
 */
export function makeFlatRepoHeader(repoName: string, repoPath: string = "", hasAgents: boolean = false, hasRunningAgents: boolean = false, hasNonStoppedAgents: boolean = false, repoRegistryName: string = registryNameOf(repoPath, repoName)): Extract<FlatEntry, { kind: "repo-header" }> {
  return { kind: "repo-header", repoName, repoRegistryName, repoPath, hasAgents, hasRunningAgents, hasNonStoppedAgents };
}

/** Create a FlatEntry of kind "system-coordinator" for tests */
export function makeFlatSystemCoordinator(state = "running", age = "5m"): Extract<FlatEntry, { kind: "system-coordinator" }> {
  return { kind: "system-coordinator", state, age };
}

/**
 * Set an agent's state field. Centralizes the type assertion needed because
 * AgentState is a string-literal union but tests often assign arbitrary state strings.
 */
export function setAgentState(agent: Agent, state: string): void {
  agent.state = state as AgentState;
}

/**
 * Create a SpawnResult that resolves with the given exit code and optional stdout/stderr content.
 * Eliminates repetitive `{ stdout: new Response("").body!, stderr: ... } as SpawnResult` in tests.
 */
export function makeSpawnResult(exitCode = 0, stdout = "", stderr = ""): SpawnResult {
  return {
    stdout: new Response(stdout).body,
    stderr: new Response(stderr).body,
    exited: Promise.resolve(exitCode),
  };
}

/**
 * Create a mock FetchLike function that returns the given response data.
 * Eliminates `(async () => ({ ok, json: async () => data })) as any` casts.
 */
export function mockFetch(data: unknown, ok = true, status = 200): FetchLike {
  return (async () => ({
    ok,
    status,
    json: async () => data,
  })) as unknown as FetchLike;
}

/**
 * End a test's child process: SIGKILL it, then wait up to `ms` for it to
 * exit. A sandboxed agent may not send signals (kill fails with EPERM), so a
 * child a test spawns should also end on its own (its own exit deadline, or
 * EOF on a pipe or pty it reads); this never waits past `ms` either way.
 */
export async function reapChild(child: { kill(signal?: NodeJS.Signals): void; exited: Promise<unknown> }, ms = 2_000): Promise<void> {
  try {
    child.kill("SIGKILL");
  } catch {
    /* EPERM in a sandbox: the child ends on its own */
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([child.exited, new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Poll `condition` until it returns true, then resolve. Throws if it never
 * becomes true within `timeoutMs`.
 *
 * Use this instead of a fixed `Bun.sleep(n)` whenever a test needs to observe
 * the result of fire-and-forget async work (a debounced write, a detached
 * promise, a spawned subprocess). A fixed sleep encodes a guess about how long
 * that work takes on an idle machine; when the machine is busy the work takes
 * longer, the sleep expires early, and the test fails for reasons that have
 * nothing to do with the behaviour under test.
 *
 * Waiting on the real condition is both more robust AND faster: it returns as
 * soon as the condition holds rather than always burning the full sleep. The
 * timeout only bounds the failure case, so it can be generous without slowing
 * down the passing path — but it sits just under bun's 5s default per-test
 * timeout so that a stuck wait reports *what* it was waiting for rather than
 * losing the race to a generic "test timed out".
 */
export async function waitFor(
  condition: () => boolean | Promise<boolean>,
  { timeoutMs = 4000, intervalMs = 5, message = "condition" }: { timeoutMs?: number; intervalMs?: number; message?: string } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await condition()) return;
    if (Date.now() >= deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms waiting for: ${message}`);
    }
    await Bun.sleep(intervalMs);
  }
}

/**
 * Poll `produce` until it returns a non-null/non-undefined value, then return
 * it. Throws on timeout. The value-returning companion to {@link waitFor} —
 * for "wait until this file parses / this record appears" style waits.
 */
export async function waitForValue<T>(
  produce: () => T | null | undefined | Promise<T | null | undefined>,
  { timeoutMs = 4000, intervalMs = 5, message = "value" }: { timeoutMs?: number; intervalMs?: number; message?: string } = {},
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await produce();
    if (value !== null && value !== undefined) return value;
    if (Date.now() >= deadline) {
      throw new Error(`waitForValue timed out after ${timeoutMs}ms waiting for: ${message}`);
    }
    await Bun.sleep(intervalMs);
  }
}

/**
 * Run `fn` with the process's local time zone set to `zone`, then restore it.
 * `bun test` runs in UTC, where a local timestamp and a UTC one read alike, so
 * a test that must tell them apart uses a zone that is not UTC.
 */
export function withTimeZone<T>(zone: string, fn: () => T): T {
  const before = process.env.TZ;
  process.env.TZ = zone;
  try {
    return fn();
  } finally {
    // Bun applies each TZ assignment at once. Unset TZ means the runner's UTC;
    // never delete TZ: after a delete Bun stops applying later assignments.
    process.env.TZ = before ?? "Etc/UTC";
  }
}
