import { expect, test } from "bun:test";
import type { AgentProbe } from "../agent-probe";
import { GIT_STATUS_PROBE_MS } from "../git-status";
import { createFakeClock } from "../peers/test-pair-transport";
import { PaneReadSkipped } from "./pane-manager";
import { RemoteInfoProbe, sameAgentProbe } from "./remote-info-probe";
import { PaneReadBusy } from "./remote-pane-reader";
import type { RemotePromptTarget } from "./remote-prompt";

const target = (id: string): RemotePromptTarget => ({ key: `peer/app/${id}`, peerId: "peer", repo: "app", id });
const probeOf = (head: string): AgentProbe => ({
  lights: { cli: true, watchdog: false, tmux: true }, git: { cleanliness: "clean", head, commits: 1 },
  paths: { allowRead: ["/data"], allowWrite: [], deny: ["/secrets"] },
});

test("sameAgentProbe: equal answers draw the same panel; any light, Git Status field or path list differing does not", () => {
  const base = probeOf("h1");
  base.lights.proxyPid = 4242;
  base.lights.proxy = true;
  expect(sameAgentProbe(null, null)).toBe(true);
  expect(sameAgentProbe(base, null)).toBe(false);
  expect(sameAgentProbe(null, base)).toBe(false);
  expect(sameAgentProbe(base, structuredClone(base))).toBe(true);
  const changed: AgentProbe[] = [
    { ...base, lights: { ...base.lights, cli: null } },
    { ...base, lights: { ...base.lights, watchdog: true } },
    { ...base, lights: { ...base.lights, tmux: false } },
    { ...base, lights: { ...base.lights, proxy: false } },
    { ...base, git: { ...base.git, cleanliness: "dirty" } },
    { ...base, git: { ...base.git, head: "h2" } },
    { ...base, git: { ...base.git, commits: 2 } },
    { ...base, paths: { ...base.paths, allowRead: ["/data", "/more"] } },
    { ...base, paths: { ...base.paths, allowRead: ["/other"] } },
    { ...base, paths: { ...base.paths, allowWrite: ["/data"] } },
    { ...base, paths: { ...base.paths, deny: [] } },
    // The same entries in another list draw another line.
    { ...base, paths: { allowRead: ["/secrets"], allowWrite: [], deny: ["/data"] } },
  ];
  for (const other of changed) {
    expect(sameAgentProbe(base, other)).toBe(false);
    expect(sameAgentProbe(other, base)).toBe(false);
  }
});

function setup() {
  const clock = createFakeClock();
  let timers = 0;
  const every = (ms: number, tick: () => void) => {
    timers++;
    const next = () => { tick(); cancel = clock.setTimer(ms, next); };
    let cancel = clock.setTimer(ms, next);
    return () => { timers--; cancel(); };
  };
  const requests: { id: string; reply: ReturnType<typeof Promise.withResolvers<AgentProbe>> }[] = [];
  const shown: [string, string | null][] = [];
  const poller = new RemoteInfoProbe(({ id }) => {
    const reply = Promise.withResolvers<AgentProbe>();
    requests.push({ id, reply });
    return reply.promise;
  }, (key, probe) => shown.push([key, probe?.git.head ?? null]), every);
  return { clock, requests, shown, poller, timers: () => timers };
}

test("probes only while selected: at once, then every GIT_STATUS_PROBE_MS, each answer shown", async () => {
  const { clock, requests, shown, poller } = setup();
  expect(GIT_STATUS_PROBE_MS).toBe(3000);
  clock.advance(3 * GIT_STATUS_PROBE_MS);
  expect(requests).toHaveLength(0);
  poller.select(target("a"));
  expect(requests.map((r) => r.id)).toEqual(["a"]);
  requests[0]!.reply.resolve(probeOf("h1"));
  await Promise.resolve();
  expect(shown).toEqual([["peer/app/a", "h1"]]);
  clock.advance(GIT_STATUS_PROBE_MS - 1);
  expect(requests).toHaveLength(1);
  clock.advance(1);
  expect(requests).toHaveLength(2);
  requests[1]!.reply.resolve(probeOf("h2"));
  await Promise.resolve();
  expect(shown.at(-1)).toEqual(["peer/app/a", "h2"]);
  clock.advance(GIT_STATUS_PROBE_MS);
  expect(requests).toHaveLength(3);
});

test("at most one probe per agent is outstanding: a tick while one is pending sends none", async () => {
  const { clock, requests, shown, poller } = setup();
  poller.select(target("a"));
  clock.advance(5 * GIT_STATUS_PROBE_MS);
  expect(requests).toHaveLength(1);
  requests[0]!.reply.resolve(probeOf("h1"));
  await Promise.resolve();
  expect(shown).toEqual([["peer/app/a", "h1"]]);
  clock.advance(GIT_STATUS_PROBE_MS);
  expect(requests).toHaveLength(2);
  // Another agent's probe does not wait on it.
  poller.select(target("b"));
  expect(requests.map((r) => r.id)).toEqual(["a", "a", "b"]);
});

test("a skipped or busy probe shows nothing; the next tick probes again", async () => {
  const { clock, requests, shown, poller } = setup();
  poller.select(target("a"));
  requests[0]!.reply.resolve(probeOf("h1"));
  await Promise.resolve();
  clock.advance(GIT_STATUS_PROBE_MS);
  requests[1]!.reply.reject(new PaneReadSkipped());
  await Promise.resolve();
  clock.advance(GIT_STATUS_PROBE_MS);
  requests[2]!.reply.reject(new PaneReadBusy());
  await Promise.resolve();
  expect(shown).toEqual([["peer/app/a", "h1"]]);
  clock.advance(GIT_STATUS_PROBE_MS);
  expect(requests).toHaveLength(4);
  requests[3]!.reply.resolve(probeOf("h2"));
  await Promise.resolve();
  expect(shown).toEqual([["peer/app/a", "h1"], ["peer/app/a", "h2"]]);
});

test("any other failure shows null; the next tick probes again", async () => {
  const { clock, requests, shown, poller } = setup();
  poller.select(target("a"));
  requests[0]!.reply.resolve(probeOf("h1"));
  await Promise.resolve();
  clock.advance(GIT_STATUS_PROBE_MS);
  requests[1]!.reply.reject(new Error("Machine is disconnected"));
  await Promise.resolve();
  expect(shown).toEqual([["peer/app/a", "h1"], ["peer/app/a", null]]);
  clock.advance(GIT_STATUS_PROBE_MS);
  requests[2]!.reply.resolve(probeOf("h2"));
  await Promise.resolve();
  expect(shown.at(-1)).toEqual(["peer/app/a", "h2"]);
});

test("a new selection or select(null) stops the timer; the same selection again changes nothing", async () => {
  const { clock, requests, shown, poller, timers } = setup();
  poller.select(target("a"));
  expect(timers()).toBe(1);
  poller.select(target("a"));
  expect(timers()).toBe(1);
  expect(requests).toHaveLength(1);
  // b's selection replaces a's timer: from now on only b is probed.
  poller.select(target("b"));
  expect(timers()).toBe(1);
  expect(requests.map((r) => r.id)).toEqual(["a", "b"]);
  requests[0]!.reply.resolve(probeOf("ha"));
  requests[1]!.reply.resolve(probeOf("hb"));
  await Promise.resolve();
  clock.advance(GIT_STATUS_PROBE_MS);
  expect(requests.map((r) => r.id)).toEqual(["a", "b", "b"]);
  // A probe that settles after its agent was deselected is still handed to
  // show, which the dashboard drops for an agent no longer selected.
  expect(shown).toEqual([["peer/app/a", "ha"], ["peer/app/b", "hb"]]);
  poller.select(null);
  expect(timers()).toBe(0);
  clock.advance(5 * GIT_STATUS_PROBE_MS);
  expect(requests).toHaveLength(3);
});
