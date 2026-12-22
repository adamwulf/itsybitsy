import type { Database } from "bun:sqlite";
import { isAbsolute, join, relative, resolve } from "node:path";
import { getCoordinatorHome, readSystemCodexSession } from "../coordinator";
import { userHome } from "../home";
import { SYSTEM_COORDINATOR_TYPE } from "../coordinator-type-names";
import { LEGACY_RUNTIME_DIR_NAME, legacyRuntimeDir, RUNTIME_DIR_NAME } from "../runtime-names";
import { classifyRole, realPath, reviewWorkload, sessionIds, type UsageRepo } from "./agents";
import { migrateUsageIndex, sessionParserVersion, type SourceRow } from "./index";
import { mergeEvent, type ParserState } from "./parsers";
import type { FileCounts, ScanOptions, Warning } from "./scan";
import {
  DEFAULT_PROVIDER, hasCounters, UNKNOWN,
  type AgentObservation, type ClaudeCostEstimate, type Harness, type SessionObservation, type Tokens, type UsageEvent,
} from "./types";

interface Repo extends UsageRepo { id: string }
interface Agent extends AgentObservation {
  key: string;
  machine: string;
  repoId: string;
  observations: { id: number; agent: AgentObservation }[];
}
interface EventObservation {
  event: UsageEvent;
  source: SourceRow;
  revision: number;
}
type CwdContext = { repo: string; worktree: string | null };
interface Session {
  key: string;
  machine: string | null;
  harness: Harness;
  provider: string;
  id: string;
  repoId: string | null;
  agentKey: string | null;
  attribution: "session_id" | "parent_session" | "agent_worktree" | "system_workspace" | "unresolved_worktree" | "cwd" | "ambiguous" | "unknown";
  sources: SourceRow[];
  observations: SessionObservation[];
  cwdContexts: [string, CwdContext | null][];
  claudeCost?: { estimate: ClaudeCostEstimate; source: SourceRow };
  events: Map<string, { event: UsageEvent; sources: number[]; revision: number; copies?: EventObservation[] }>;
}

interface ReportContext {
  path: string;
  machine: string;
  localSource: string;
  registered: Set<string>;
  selected: Set<string>;
  options: ScanOptions;
  files: FileCounts;
  warnings: Warning[];
  changed: boolean;
  completedAt: string;
}

function group<K, T>(index: Map<K, T[]>, key: K, value: T): void {
  const values = index.get(key);
  if (values) values.push(value);
  else index.set(key, [value]);
}

function unique<T>(values: Iterable<T>): T | null {
  const set = new Set(values);
  return set.size === 1 ? set.values().next().value! : null;
}

function compareCostSources(left: NonNullable<Session["claudeCost"]>, right: NonNullable<Session["claudeCost"]>): number {
  return (left.estimate.through ?? "").localeCompare(right.estimate.through ?? "") ||
    Number(left.source.status === "available") - Number(right.source.status === "available") ||
    left.source.observed_at - right.source.observed_at || left.source.id - right.source.id;
}

function behind(path: string, parent: string): string | null {
  const suffix = relative(parent, path);
  return suffix === ".." || suffix.startsWith("../") || isAbsolute(suffix) ? null : suffix;
}

export const SYSTEM_REPO_ID = "system-coordinator";

function normalizedProvider(value: string): string {
  // The provider IDs used by the LM Studio and Fugu launch overrides.
  switch (value.toLowerCase()) {
    case "itsybitsy_lmstudio":
    case "lm-studio":
    case "lm_studio":
      return "lmstudio";
    case "sakana":
      return "fugu";
    default:
      return value.toLowerCase();
  }
}

function snapshotKey(event: UsageEvent): string | null {
  const total = Object.entries(event.counters).filter(([key]) => key.startsWith("total."));
  return total.length ? JSON.stringify(total.sort(([left], [right]) => left.localeCompare(right))) : null;
}

function reconcileCodexSessions(sessions: Map<string, Session>, warnings: Warning[]): void {
  const snapshotKeys = new Map<string, Set<string>>();
  for (const session of sessions.values()) {
    if (session.harness !== "codex") continue;
    for (const [key, { event }] of session.events) if (event.suppressed) session.events.delete(key);
    const keys = [...session.events.values()].map(({ event }) => snapshotKey(event)).filter((key): key is string => !!key);
    snapshotKeys.set(session.id, new Set(keys));
  }
  for (const session of sessions.values()) {
    if (session.harness !== "codex") continue;
    const forkedFrom = unique(session.observations.map(item => item.forkedFrom).filter((id): id is string => !!id));
    const parentSnapshots = forkedFrom && snapshotKeys.get(forkedFrom);
    let inCopiedPrefix = !!forkedFrom;
    let matchedParent = false;
    let omitted = 0;
    const sourceEvents = [...session.events.values()].sort((a, b) =>
      (a.event.time ?? "").localeCompare(b.event.time ?? ""));
    for (const { event } of sourceEvents) {
      if (!inCopiedPrefix) break;
      if (event.codexRequest || event.forkUnverified === false) {
        inCopiedPrefix = false;
        break;
      }
      const key = snapshotKey(event);
      if (key && parentSnapshots && parentSnapshots.has(key)) matchedParent = true;
      else if (matchedParent) {
        inCopiedPrefix = false;
        break;
      }
      session.events.delete(event.key);
      if (!matchedParent) omitted++;
    }
    if (omitted) warnings.push({ code: "unverified-fork-usage", path: session.sources[0]!.path, count: omitted });
    const requests = new Map<number, UsageEvent[]>();
    for (const { event } of sourceEvents) if (event.codexRequest && event.time) {
      group(requests, Math.floor(Date.parse(event.time) / 1000), event);
    }
    const candidatesByEvent = new Map<string, { request: UsageEvent; exact: boolean }[]>();
    for (const { event } of sourceEvents) {
      if (event.codexRequest || event.timeUncertain || !event.time) continue;
      const time = Date.parse(event.time);
      const second = Math.floor(time / 1000);
      const candidates = [];
      for (let bucket = second - 2; bucket <= second + 2; bucket++) candidates.push(...requests.get(bucket) ?? []);
      const matches = candidates.filter(request => {
        const distance = Math.abs(time - Date.parse(request.time!));
        if (distance !== 0 && (!event.turnId || event.turnId !== request.turnId || distance > 2_000)) return false;
        const common = fields.filter(field => event[field] !== null && request[field] !== null);
        return common.some(field => (field === "input" || field === "output") && event[field]! > 0) &&
          common.every(field => event[field] === request[field]);
      });
      if (matches.length) candidatesByEvent.set(event.key, matches.map(request => ({ request, exact: time === Date.parse(request.time!) })));
    }
    const paired = new Set<string>();
    const usedRequests = new Set<string>();
    for (const exact of [true, false]) {
      const possible = new Map<string, UsageEvent>();
      const frequency = new Map<string, number>();
      for (const [key, matches] of candidatesByEvent) {
        if (paired.has(key)) continue;
        const remaining = matches.filter(match => match.exact === exact && !usedRequests.has(match.request.key));
        for (const { request } of remaining) frequency.set(request.key, (frequency.get(request.key) ?? 0) + 1);
        if (remaining.length === 1) possible.set(key, remaining[0]!.request);
      }
      for (const [key, request] of possible) {
        if (frequency.get(request.key) !== 1) continue;
        const canonical = session.events.get(request.key);
        const legacy = session.events.get(key);
        if (!canonical || !legacy) continue;
        canonical.event = mergeEvent(canonical.event, legacy.event, "first");
        canonical.sources = [...new Set([...canonical.sources, ...legacy.sources])];
        paired.add(key);
        usedRequests.add(request.key);
      }
    }
    const ranges = new Map<string, [number, number][]>();
    const rank = (event: UsageEvent) => event.codexRequest || paired.has(event.key) ? 0 : event.timeUncertain ? 2 : 1;
    sourceEvents.sort((a, b) => rank(a.event) - rank(b.event));
    for (const { event } of sourceEvents) {
      if (!session.events.has(event.key)) continue;
      const range = event.counterRange;
      if (range) for (const field of fields) {
        const end = range.end[field];
        const value = event[field];
        if (value === null || !value || end === undefined || end < value) continue;
        const start = end - value;
        const key = `${range.segment}:${field}`;
        const covered = ranges.get(key) ?? [];
        let from = start;
        let to = end;
        let accounted = 0;
        let first = 0;
        while (first < covered.length && covered[first]![1] < start) first++;
        let next = first;
        while (next < covered.length && covered[next]![0] <= end) {
          const [lo, hi] = covered[next++]!;
          accounted += Math.max(0, Math.min(hi, end) - Math.max(lo, start));
          from = Math.min(lo, from);
          to = Math.max(hi, to);
        }
        covered.splice(first, next - first, [from, to]);
        ranges.set(key, covered);
        if (accounted && !event.codexRequest) event[field] = accounted < value ? value - accounted : null;
      }
      // A paired snapshot calibrates the legacy range. Keep its coverage so
      // copies of that snapshot cannot also contribute the owned request.
      if (paired.has(event.key) || !hasCounters(event)) session.events.delete(event.key);
    }
  }
}

function readRepos(db: Database): Map<string, Repo> {
  type Row = { path: string; canonical_path: string; name: string; stable_id: string | null; available: number };
  const rows = db.query<Row, []>("SELECT * FROM repos ORDER BY path").all();
  const stableIds = new Map(rows.filter(row => row.stable_id).map(row => [row.canonical_path, row.stable_id!]));
  return new Map(rows.map(row => [row.path, {
    path: row.path, canonicalPath: row.canonical_path, name: row.name, stableId: row.stable_id, available: !!row.available,
    id: row.stable_id ?? stableIds.get(row.canonical_path) ?? `path:${row.canonical_path}`,
  }]));
}

function readAgents(sources: SourceRow[], repos: Map<string, Repo>): Agent[] {
  const byId = new Map<string, { source: SourceRow; observation: AgentObservation; repoId: string }[]>();
  for (const source of sources) {
    if (!source.agent || !source.machine || !source.repo_path) continue;
    const repo = repos.get(source.repo_path);
    if (!repo) continue;
    const observation: AgentObservation = JSON.parse(source.agent);
    const repoId = source.repo_identity ?? repo.id;
    const key = JSON.stringify([source.machine, repoId, observation.id]);
    group(byId, key, { source, observation, repoId });
  }

  const agents: Agent[] = [];
  for (const [key, entries] of byId) {
    const generation = (agent: AgentObservation) => agent.createdAt?.slice(0, 19) ?? null;
    const generations = new Map<string, typeof entries>();
    const known = entries.filter(entry => entry.observation.createdAt);
    for (const entry of entries) {
      const { observation } = entry;
      // A name and queue address may be reused. A rehire preserves creation time.
      const matches = known.filter(candidate => !observation.queueKey || !candidate.observation.queueKey ||
        observation.queueKey === candidate.observation.queueKey);
      const cohort = generation(observation) ?? unique(matches.map(candidate => generation(candidate.observation))) ??
        `unknown:${observation.queueKey ?? ""}`;
      group(generations, cohort, entry);
    }
    for (const [cohort, snapshots] of generations) {
      snapshots.sort((a, b) => Number(!b.observation.archiveKey) - Number(!a.observation.archiveKey) ||
        (b.observation.archivedAt ?? b.observation.archiveLocalTime ?? "")
          .localeCompare(a.observation.archivedAt ?? a.observation.archiveLocalTime ?? "") || b.source.id - a.source.id);
      for (const { observation } of snapshots) {
        observation.reviewWorkload = reviewWorkload(observation);
        Object.assign(observation, classifyRole(observation.id, observation.declaredType, observation.worker));
      }
      const { source, observation, repoId } = snapshots[0]!;
      const role = snapshots.find(entry => entry.observation.roleSource !== "unknown")?.observation ?? observation;
      agents.push({
        ...observation,
        createdAt: snapshots.find(snapshot => snapshot.observation.createdAt)?.observation.createdAt ?? null,
        role: role.role, roleSource: role.roleSource, roleConfidence: role.roleConfidence,
        reviewWorkload: snapshots.find(snapshot => snapshot.observation.reviewWorkload)?.observation.reviewWorkload,
        key: JSON.stringify([key, cohort]), machine: source.machine!, repoId,
        observations: snapshots.map(({ source, observation }) => ({ id: source.id, agent: observation })),
      });
    }
  }
  return agents;
}

function readSystemAgent(db: Database, machine: string, committed = false): { agent: Agent; changed: boolean } {
  const key = JSON.stringify([machine, SYSTEM_REPO_ID, "@system"]);
  const row = db.query<{ observation: string }, [string]>("SELECT observation FROM agents WHERE agent_key = ?").get(key);
  const previous: Agent | undefined = row && JSON.parse(row.observation);
  const recorded = committed ? null : readSystemCodexSession();
  const agent: Agent = previous ?? {
    id: "@system", key, machine, repoId: SYSTEM_REPO_ID,
    queueKey: null, createdAt: null, archivedAt: null, archiveTimeSource: null, archiveKey: null,
    declaredType: SYSTEM_COORDINATOR_TYPE, ...classifyRole("@system", SYSTEM_COORDINATOR_TYPE, null),
    worker: null, configuredModel: null, harness: "claude", provider: "anthropic", sessions: {}, observations: [],
  };
  if (!recorded || (agent.sessions.codex === recorded.sessionId && agent.configuredModel === recorded.model)) {
    return { agent, changed: false };
  }
  const history = new Set(sessionIds(agent).map(session => session.id));
  history.delete(recorded.sessionId);
  agent.sessionHistory = [...history].map(id => ({ harness: "codex", id }));
  agent.sessions.codex = recorded.sessionId;
  agent.configuredModel = recorded.model;
  agent.harness = "codex";
  agent.provider = recorded.model.startsWith("lmstudio:") ? "lmstudio" : "openai";
  return { agent, changed: true };
}

function modificationTime(source: SourceRow): number {
  const fingerprint = JSON.parse(source.fingerprint);
  return (source.repo_path ? JSON.parse(fingerprint[0]) : fingerprint)[3];
}

function reconcileEventCopies(copies: EventObservation[], harness: Harness, conflicts: Map<string, number>): UsageEvent {
  const hasArchive = copies.some(copy => copy.source.repo_path);
  const localNative = (source: SourceRow) => !source.repo_path && !source.external;
  if (hasArchive) {
    // Rank the raw observations first. A merge can fill fields from a copy,
    // so the merged counters cannot be used as that copy's own evidence.
    copies.sort((a, b) => {
      const revision = b.revision - a.revision;
      const modified = modificationTime(b.source) - modificationTime(a.source);
      if (harness === "agy") {
        return revision || a.source.external - b.source.external || modified || Number(hasCounters(b.event)) - Number(hasCounters(a.event));
      }
      return revision || Number(!!b.event.claudeFinal) - Number(!!a.event.claudeFinal) ||
        Number(localNative(b.source)) - Number(localNative(a.source)) || modified;
    });
  }
  const primary = copies[0]!;
  let merged = primary.event;
  for (const copy of copies.slice(1)) {
    const differentTime = primary.event.time !== copy.event.time;
    const differentCounters = fields.some(field => primary.event[field] !== copy.event[field] &&
      (harness === "agy" || (primary.event[field] !== null && copy.event[field] !== null)));
    const knownRevision = primary.revision > copy.revision;
    const preferPrimary = knownRevision || (hasArchive &&
      (differentTime || differentCounters || !!primary.event.claudeFinal !== !!copy.event.claudeFinal));
    const archive = copy.source.repo_path ? copy.source : primary.source.repo_path ? primary.source : null;
    if (archive && !knownRevision && (differentTime || differentCounters) && primary.event.claudeFinal === copy.event.claudeFinal) {
      const newer = modificationTime(primary.source) > modificationTime(copy.source);
      if (!newer || (primary.source.external && !copy.source.external)) {
        conflicts.set(archive.path, (conflicts.get(archive.path) ?? 0) + 1);
      }
    }
    if (preferPrimary && harness === "agy") continue;
    merged = mergeEvent(merged, copy.event, preferPrimary ? "first" : undefined);
  }
  return merged;
}

async function readSessions(
  db: Database, sources: SourceRow[], repos: Map<string, Repo>, agents: Agent[], localMachine: string,
  system: Agent, warnings: Warning[], committed = false,
): Promise<Session[]> {
  const bySession = new Map<string, Agent[]>();
  const byWorktree = new Map<string, Agent[]>();
  if (system.sessions.codex) {
    agents.push(system);
    for (const { harness, id } of sessionIds(system)) group(bySession, JSON.stringify([harness, id]), system);
  }
  for (const agent of agents) {
    group(byWorktree, JSON.stringify([agent.repoId, agent.id]), agent);
    for (const observation of agent.observations) {
      for (const { harness, id } of sessionIds(observation.agent)) {
        group(bySession, JSON.stringify([harness, id]), agent);
      }
    }
  }
  const sessions = new Map<string, Session>();
  const sourceSessions = new Map<number, Session>();
  const getSession = (harness: Harness, id: string): Session => {
    const key = JSON.stringify([harness, id]);
    let session = sessions.get(key);
    if (!session) {
      session = {
        key, machine: null, harness, provider: DEFAULT_PROVIDER[harness], id,
        repoId: null, agentKey: null, attribution: "unknown", observations: [], cwdContexts: [], sources: [], events: new Map(),
      };
      sessions.set(key, session);
    }
    return session;
  };
  for (const source of sources) {
    if (source.kind === "agent" || source.kind === "lmstudio-chat" || source.kind === "lmstudio-log" || !source.parser_state) continue;
    const { session, claudeCost, foreignClaudeSessions }: ParserState = JSON.parse(source.parser_state);
    if (!session.id) continue;
    const merged = getSession(source.kind, session.id);
    merged.observations.push(session);
    merged.sources.push(source);
    merged.machine ??= source.machine;
    if (claudeCost) {
      const candidate = { estimate: claudeCost, source };
      if (!merged.claudeCost || compareCostSources(candidate, merged.claudeCost) > 0) merged.claudeCost = candidate;
    }
    sourceSessions.set(source.id, merged);
    for (const observation of foreignClaudeSessions ?? []) {
      const foreign = getSession("claude", observation.id);
      foreign.observations.push(observation);
      foreign.sources.push(source);
      foreign.machine ??= source.machine;
    }
  }
  const localAgyScope = `agy:${join(userHome(), ".gemini", "antigravity-cli", "brain")}`;
  type AgyHint = { scope: string; conversation_id: string; workspaces: string; parent_id: string | null };
  const agyHints = new Map<string, AgyHint[]>();
  for (const hint of db.query<AgyHint, []>("SELECT * FROM agy_conversations ORDER BY scope, conversation_id").all()) {
    if (committed && hint.scope !== localAgyScope) continue;
    group(agyHints, hint.conversation_id, hint);
  }
  for (const [id, hints] of agyHints) {
    const session = getSession("agy", id);
    const local = hints.find(hint => hint.scope === localAgyScope);
    const transcriptScopes = new Set(session.sources.map(source => source.scope));
    const matching = hints.filter(hint => transcriptScopes.has(hint.scope));
    let preferred = matching;
    if (!session.sources.length) preferred = local ? [local] : hints;
    // Agent archives were copied from the local agy store. An unrelated
    // backup summary alone cannot establish the workspace of a transcript.
    if (local && (transcriptScopes.has(local.scope) || session.sources.some(source => source.repo_path))) preferred = [local];
    if (local && preferred.includes(local)) session.machine ??= localMachine;
    const hasCwd = session.observations.some(observation => observation.cwd);
    const hasParent = session.observations.some(observation => observation.parentId);
    for (const hint of preferred) {
      const cwds: string[] = hasCwd ? [] : JSON.parse(hint.workspaces);
      const parentId = hasParent ? null : hint.parent_id;
      for (const cwd of cwds.length ? cwds : [null]) {
        session.observations.push({ id, cwd, parentId, origin: null, provider: null, models: [] });
      }
    }
  }

  const agentsByKey = new Map(agents.map(agent => [agent.key, agent]));
  const systemPaths = [getCoordinatorHome(), legacyRuntimeDir(userHome())];
  const systemWorkspaces = new Set(committed ? systemPaths : await Promise.all(systemPaths.map(realPath)));
  const cwdCache = new Map<string, CwdContext | null>();
  if (committed) {
    for (const { contexts } of db.query<{ contexts: string }, []>(`
      SELECT json_extract(observation, '$.cwdContexts') AS contexts FROM sessions
      WHERE json_type(observation, '$.cwdContexts') = 'array'
    `).iterate()) {
      for (const [cwd, context] of JSON.parse(contexts) as Session["cwdContexts"]) cwdCache.set(cwd, context);
    }
  }
  const orderedRepos = Array.from(repos.values()).sort((a, b) => b.canonicalPath.length - a.canonicalPath.length);
  const resolveCwd = async (cwd: string) => {
    if (!cwdCache.has(cwd)) {
      const canonical = committed ? resolve(cwd) : await realPath(resolve(cwd));
      if (systemWorkspaces.has(canonical)) {
        const context = { repo: SYSTEM_REPO_ID, worktree: null };
        cwdCache.set(cwd, context);
        return context;
      }
      const repoSuffix = (repo: Repo) => behind(canonical, repo.canonicalPath) ?? (committed ? behind(canonical, repo.path) : null);
      const repo = orderedRepos.find(repo => repoSuffix(repo) !== null);
      const suffix = repo ? repoSuffix(repo) : null;
      const [runtime, agents, id, work] = suffix?.split("/") ?? [];
      const worktree = (runtime === RUNTIME_DIR_NAME || runtime === LEGACY_RUNTIME_DIR_NAME) &&
        agents === "agents" && work === "repo" ? id ?? null : null;
      cwdCache.set(cwd, repo ? { repo: repo.id, worktree } : null);
    }
    return cwdCache.get(cwd) ?? null;
  };
  const parents = new Map<string, string>();
  const priorLocations = new Map(db.query<{
    session_key: string; repo_id: string | null; agent_key: string | null; attribution: Session["attribution"];
    sources: string; has_contexts: number;
  }, []>(`
    SELECT session_key, repo_id, agent_key, attribution,
      json_extract(observation, '$.sources') AS sources, json_type(observation, '$.cwdContexts') IS NOT NULL AS has_contexts
    FROM sessions WHERE attribution IN ('cwd', 'agent_worktree', 'unresolved_worktree', 'system_workspace')
  `).all().map(row => [row.session_key, row]));
  const historicalPaths = new Map<string, string[]>();
  for (const row of db.query<{ id: string; path: string }, []>("SELECT id, path FROM repo_history_paths").all()) {
    group(historicalPaths, row.id, row.path);
  }
  const sourcesById = new Map(sources.map(source => [source.id, source]));
  for (const session of sessions.values()) {
    const cwds = new Set(session.observations.map(item => item.cwd).filter((cwd): cwd is string => !!cwd && isAbsolute(cwd)));
    const contexts = [];
    for (const cwd of cwds) {
      const context = await resolveCwd(cwd);
      session.cwdContexts.push([cwd, context]);
      if (context) contexts.push(context);
    }
    const prior = priorLocations.get(session.key);
    let cwdRepo = unique(contexts.map(context => context.repo));
    let cwdAgent = unique(contexts.filter(context => context.repo === cwdRepo && context.worktree).map(context => context.worktree!));
    // Phase 1 stored the resolved ownership but not the cwd resolution. Its
    // direct location is still usable when every contributing source was local.
    const previousSources: number[] = committed && prior && !prior.has_contexts ? JSON.parse(prior.sources) : [];
    const reuseLocation = previousSources.length > 0 && previousSources.every(id => sourcesById.has(id));
    if (reuseLocation && prior) {
      cwdRepo = prior.repo_id;
      cwdAgent = prior.agent_key ? agentsByKey.get(prior.agent_key)?.id ?? null : null;
    }
    const priorRepo = prior?.attribution === "system_workspace" ? null : prior?.repo_id;
    if (cwdRepo && priorRepo && !priorRepo.startsWith("path:") &&
        historicalPaths.get(cwdRepo)?.some(path => historicalPaths.get(priorRepo)?.includes(path))) {
      cwdRepo = priorRepo;
    }
    const exact = new Set(bySession.get(session.key) ?? []);
    const exactOwner = unique(exact) ?? (cwdRepo ? unique([...exact].filter(agent =>
      agent.repoId === cwdRepo && (!cwdAgent || agent.id === cwdAgent))) : null);
    const firstTime = session.sources.map(source => JSON.parse(source.parser_state!) as ParserState)
      .filter(state => state.session.id === session.id).map(state => state.firstTime)
      .filter((time): time is string => !!time).sort()[0];
    const worktreeOwner = cwdRepo && cwdAgent && session.machine === localMachine && !exact.size && firstTime
      ? unique((byWorktree.get(JSON.stringify([cwdRepo, cwdAgent])) ?? []).filter(agent => {
        if (!agent.createdAt || agent.createdAt > firstTime) return false;
        if (agent.observations.some(({ agent }) => !agent.archiveKey)) return true;
        const retirements = agent.observations.map(({ agent }) => agent.archivedAt);
        return retirements.some(retiredAt => !retiredAt || retiredAt >= firstTime);
      })) : null;
    const coordinator = !exact.size && cwdRepo === SYSTEM_REPO_ID && session.harness === "claude" &&
      session.machine === localMachine ? system : null;
    if (coordinator && !agentsByKey.has(coordinator.key)) {
      agentsByKey.set(coordinator.key, coordinator);
      agents.push(coordinator);
    }
    const owner = exactOwner ?? worktreeOwner ?? coordinator;
    session.agentKey = owner?.key ?? null;
    session.machine = owner?.machine ?? session.machine;
    session.repoId = owner?.repoId ?? unique([...exact].map(agent => agent.repoId)) ?? cwdRepo;
    session.attribution = exactOwner ? "session_id" : worktreeOwner ? "agent_worktree" : coordinator ? "system_workspace" :
      exact.size ? "ambiguous" : cwdAgent || (reuseLocation && prior?.attribution === "unresolved_worktree") ? "unresolved_worktree" :
        cwdRepo ? "cwd" : "unknown";
    const parent = unique(session.observations.map(item => item.parentId).filter((id): id is string => !!id));
    if (parent) parents.set(session.key, JSON.stringify([session.harness, parent]));
  }
  for (const session of sessions.values()) {
    if (session.attribution === "session_id" || session.attribution === "ambiguous") continue;
    const seen = new Set([session.key]);
    let parent = parents.get(session.key);
    while (parent && !seen.has(parent)) {
      seen.add(parent);
      const owner = sessions.get(parent);
      const parentAgent = owner?.agentKey ? agentsByKey.get(owner.agentKey) : unique(bySession.get(parent) ?? []);
      if (parentAgent && (!session.agentKey || session.repoId === parentAgent.repoId)) {
        session.agentKey = parentAgent.key;
        session.repoId = parentAgent.repoId;
        session.machine = parentAgent.machine;
        session.attribution = "parent_session";
        break;
      }
      parent = parents.get(parent);
    }
  }

  for (const session of sessions.values()) {
    if (session.attribution === "cwd" && session.repoId === SYSTEM_REPO_ID) session.attribution = "ambiguous";
    const providers = new Set(session.observations.map(item => item.provider && normalizedProvider(item.provider)).filter(
      (provider): provider is string => !!provider,
    ));
    const owner = session.agentKey && agentsByKey.get(session.agentKey);
    const ownerProvider = owner && owner.harness === session.harness &&
      (owner.key !== system.key || owner.sessions.codex === session.id);
    session.provider = unique(providers) ?? (providers.size ? UNKNOWN : ownerProvider
      ? owner.provider : DEFAULT_PROVIDER[session.harness]);
  }
  const eventRows = db.query<{ source_id: number; observation: string; revision: number }, []>(
    `SELECT source_id, observation, revision FROM source_events
      JOIN sources ON sources.id = source_events.source_id
      ${committed ? "WHERE sources.external = 0" : ""}
      ORDER BY revision DESC, sources.status = 'available' DESC, sources.observed_at DESC, source_id DESC, event_key`,
  );
  const conflicts = new Map<string, number>();
  const claudeResponses = new Map<string, Session>();
  for (const row of eventRows.iterate()) {
    let session = sourceSessions.get(row.source_id);
    if (!session) continue;
    const event: UsageEvent = JSON.parse(row.observation);
    const source = sourcesById.get(row.source_id)!;
    if (session.harness === "claude") {
      if (source.repo_path && event.originSessionId && event.originSessionId !== session.id) {
        session = getSession("claude", event.originSessionId);
        if (!session.sources.length) {
          session.sources.push(source);
          session.machine = source.machine;
        }
      }
      // A child transcript moved outside subagents/ can carry its parent's
      // sessionId. Claude response IDs still identify the same API response.
      const other = claudeResponses.get(event.key);
      if (other && other !== session) {
        const record = other.events.get(event.key)!;
        const recordedOwner = record.event.originSessionId === other.id;
        const incomingOwner = event.originSessionId === session.id;
        if (recordedOwner && incomingOwner && other.agentKey !== session.agentKey) event.ownerUncertain = true;
        const score = (candidate: Session, origin: boolean) => Number(origin) * 4 + Number(!!candidate.agentKey) * 2 +
          Number(candidate.observations.some(observation => observation.parentId));
        if (score(other, recordedOwner) >= score(session, incomingOwner)) session = other;
        else {
          const previous = other.events.get(event.key)!;
          session.events.set(event.key, previous);
          other.events.delete(event.key);
        }
      }
      claudeResponses.set(event.key, session);
    }
    const existing = session.events.get(event.key);
    if (existing) {
      const copies = existing.copies ??= [{ event: existing.event, source: sourcesById.get(existing.sources[0]!)!, revision: existing.revision }];
      copies.push({ event, source, revision: row.revision });
      existing.sources.push(row.source_id);
    } else {
      session.events.set(event.key, { event, sources: [row.source_id], revision: row.revision });
    }
  }
  for (const session of sessions.values()) for (const record of session.events.values()) {
    if (!record.copies) continue;
    record.event = reconcileEventCopies(record.copies, session.harness, conflicts);
    record.revision = record.copies[0]!.revision;
    delete record.copies;
  }
  for (const [path, count] of conflicts) warnings.push({ code: "conflicting-transcript-copy", path, count });
  reconcileCodexSessions(sessions, warnings);
  // A session that moved away with its agent is counted where it went: here,
  // where the agent's newest record is that move's archive, its events are
  // left out. The session itself stays (its children are this machine's).
  for (const agent of agents) {
    const moved = agent.observations[0]?.agent.movedTo;
    if (moved?.sessionId) sessions.get(JSON.stringify(["claude", moved.sessionId]))?.events.clear();
  }
  return [...sessions.values()];
}

function persist(db: Database, agents: Agent[], sessions: Session[]): void {
  const previousAgents = new Map(db.query<{ agent_key: string; observation: string }, []>(
    "SELECT agent_key, observation FROM agents",
  ).all().map(row => [row.agent_key, row.observation]));
  type SessionRow = { session_key: string; event_hash: string; attribution: string; agent_key: string | null;
    observation: string; repo_id: string | null; machine: string | null; provider: string };
  const previousSessions = new Map(db.query<SessionRow, []>("SELECT * FROM sessions").all().map(row => [row.session_key, row]));
  const insertAgent = db.query("INSERT OR REPLACE INTO agents VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const insertSession = db.query(`
    INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_key) DO UPDATE SET machine = excluded.machine, provider = excluded.provider, repo_id = excluded.repo_id,
      agent_key = excluded.agent_key, attribution = excluded.attribution, observation = excluded.observation, event_hash = excluded.event_hash
  `);
  const insertEvent = db.query("INSERT INTO usage_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const deleteEvents = db.query("DELETE FROM usage_events WHERE session_key = ?");
  for (const agent of agents) {
    const observation = JSON.stringify(agent);
    if (previousAgents.get(agent.key) !== observation) insertAgent.run(
      agent.key, agent.machine, agent.repoId, agent.id, agent.createdAt, agent.harness, agent.provider, agent.configuredModel,
      agent.declaredType, agent.role, agent.roleSource, observation,
    );
    previousAgents.delete(agent.key);
  }
  for (const session of sessions) {
    const observation = JSON.stringify({
      sources: session.sources.map(source => source.id), sessions: session.observations,
      cwdContexts: session.cwdContexts, claudeCost: session.claudeCost?.estimate,
    });
    const hash = new Bun.CryptoHasher("sha256");
    for (const value of session.events.values()) hash.update(JSON.stringify(value));
    const digest = hash.digest("hex");
    const previous = previousSessions.get(session.key);
    previousSessions.delete(session.key);
    if (!previous || previous.event_hash !== digest || previous.attribution !== session.attribution ||
        previous.agent_key !== session.agentKey || previous.observation !== observation || previous.repo_id !== session.repoId ||
        previous.machine !== session.machine || previous.provider !== session.provider) {
      insertSession.run(session.key, session.machine, session.harness, session.provider, session.id, session.repoId,
        session.agentKey, session.attribution, observation, digest);
    }
    if (previous?.event_hash === digest) continue;
    deleteEvents.run(session.key);
    for (const { event, sources } of session.events.values()) insertEvent.run(
      session.key, event.key, event.timeUncertain ? null : event.time, event.model, event.input, event.output, event.cacheRead,
      event.cacheWrite, event.reasoning, Number(!!event.timeUncertain), JSON.stringify(event.counters), JSON.stringify(sources),
      event.provider ? normalizedProvider(event.provider) : null, Number(!!event.ownerUncertain),
    );
  }
  for (const key of previousSessions.keys()) {
    deleteEvents.run(key);
    db.query("DELETE FROM sessions WHERE session_key = ?").run(key);
  }
  for (const key of previousAgents.keys()) db.query("DELETE FROM agents WHERE agent_key = ?").run(key);
}

/** Mixed scans can merge counters from multiple origins. Reconcile the committed
 * local observations independently before projecting a publication. */
export async function reconcileLocalUsage(db: Database, target: Database): Promise<void> {
  const repos = readRepos(db);
  const sources = db.query<SourceRow, []>("SELECT * FROM sources WHERE external = 0 ORDER BY path").all();
  const agents = readAgents(sources, repos);
  const system = readSystemAgent(db, "local", true).agent;
  const sessions = await readSessions(db, sources, repos, agents, "local", system, [], true);
  migrateUsageIndex(target);
  persist(target, agents, sessions);
}

const emptyTokens = (): Tokens => ({ input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: null });
const coverageCounts = () => ({ agents: 0, matched: 0, withTokens: 0 });
const fields = ["input", "output", "cacheRead", "cacheWrite", "reasoning"] as const;

/** Current agy observations represent missing steps as events. Older
 * unmetered sessions can have only the file diagnostic. */
export function sourceHasMissingCounters(harness: Harness, metered: boolean,
  source: Pick<SourceRow, "parser_version" | "diagnostics">): boolean {
  return (harness !== "agy" || (!metered && source.parser_version < sessionParserVersion("agy"))) &&
    JSON.parse(source.diagnostics).missingCounters > 0;
}

function addTokens(total: Tokens, tokens: Tokens): void {
  for (const field of fields) if (tokens[field] !== null) total[field] = (total[field] ?? 0) + tokens[field];
}

interface CoverageDimensions {
  month: string | null;
  repoId: string | null;
  harness: Harness;
  provider: string;
}

export async function buildReport(db: Database, context: ReportContext) {
  const repos = readRepos(db);
  const allSources = db.query<SourceRow, []>("SELECT * FROM sources ORDER BY path").all();
  const system = readSystemAgent(db, context.localSource);
  const missingCwdEvidence = db.query("SELECT 1 FROM sessions WHERE json_type(observation, '$.cwdContexts') IS NULL LIMIT 1").get();
  if (context.changed || system.changed || missingCwdEvidence) {
    const agents = readAgents(allSources, repos);
    const diagnostics: Warning[] = [];
    persist(db, agents, await readSessions(db, allSources, repos, agents, context.localSource, system.agent, diagnostics));
    db.exec("DELETE FROM reconciliation_warnings");
    db.query("INSERT INTO reconciliation_warnings VALUES (?)").run(JSON.stringify(diagnostics));
  }
  const diagnostics = db.query<{ warnings: string }, []>("SELECT warnings FROM reconciliation_warnings").get();
  if (diagnostics) context.warnings.push(...JSON.parse(diagnostics.warnings));
  for (const source of allSources) if (source.status !== "available") {
    const { unverifiedFork } = JSON.parse(source.diagnostics) as { unverifiedFork?: number };
    if (unverifiedFork) context.warnings.push({ code: "unverifiedFork", path: source.path, count: unverifiedFork });
  }
  const agents = db.query<{ observation: string }, []>("SELECT observation FROM agents ORDER BY agent_key").all()
    .map(row => JSON.parse(row.observation) as Agent);
  const agentsByKey = new Map(agents.map(agent => [agent.key, agent]));
  const { options, selected } = context;
  const scopedRepos = new Map<string, Omit<Repo, "available"> & { available: boolean | null; registered: boolean }>();
  for (const repo of repos.values()) {
    if (selected.size && !selected.has(repo.path)) continue;
    const registered = context.registered.has(repo.path);
    if (registered || !scopedRepos.has(repo.id)) {
      scopedRepos.set(repo.id, { ...repo, registered, available: registered ? repo.available : null });
    }
  }
  if (!selected.size) {
    for (const repo of db.query<{ id: string; path: string; name: string }, []>("SELECT id, path, name FROM repo_history ORDER BY id").all()) {
      // Path-based identities are superseded when a stable ID is discovered.
      if (scopedRepos.has(repo.id) || repo.id.startsWith("path:")) continue;
      scopedRepos.set(repo.id, { ...repo, canonicalPath: repo.path, stableId: repo.id, available: null, registered: false });
    }
  }
  const repoIds = new Set(scopedRepos.keys());
  if (!selected.size) repoIds.add(SYSTEM_REPO_ID);
  const inScope = (repo: string | null) => repo === null ? !selected.size : repoIds.has(repo);
  const localDate = new Intl.DateTimeFormat("en", { timeZone: options.timezone, year: "numeric", month: "2-digit", day: "2-digit" });
  const day = (time: string) => {
    const parts = localDate.formatToParts(new Date(time));
    const component = (name: string) => parts.find(part => part.type === name)?.value ?? "";
    return `${component("year").padStart(4, "0")}-${component("month")}-${component("day")}`;
  };
  const inWindow = (date: string | null) => !options.since || (date !== null && date >= options.since);
  const coverage = new Map<string, CoverageDimensions & ReturnType<typeof coverageCounts>>();
  const harnessCoverage = new Map<string, Pick<CoverageDimensions, "harness" | "provider"> & ReturnType<typeof coverageCounts>>();
  const declared = new Map<string, number>();
  const effective = new Map<string, number>();
  const roleEvidence = new Map<string, { role: string; source: string; count: number }>();
  const workloads = new Map<string, { kind: string; source: string; count: number }>();
  const configuredModels = new Map<string, { harness: Harness; provider: string; model: string | null; agents: number }>();
  const byAgent = new Map(db.query<{ agent_key: string; metered: number }, []>(`
    SELECT agent_key, MAX(EXISTS(SELECT 1 FROM usage_events WHERE usage_events.session_key = sessions.session_key
      AND owner_uncertain = 0 AND COALESCE(input, output, cache_read, cache_write, reasoning) IS NOT NULL)) AS metered
    FROM sessions WHERE agent_key IS NOT NULL GROUP BY agent_key
  `).all().map(row => [row.agent_key, !!row.metered]));
  let cohort = 0;
  let unknownCreationTime = 0;
  for (const agent of agents) {
    if (!inScope(agent.repoId)) continue;
    const date = agent.createdAt ? day(agent.createdAt) : null;
    if (!date) unknownCreationTime++;
    if (!inWindow(date)) continue;
    cohort++;
    const matched = byAgent.has(agent.key);
    const withTokens = byAgent.get(agent.key);
    const month = date?.slice(0, 7) ?? null;
    const key = JSON.stringify([month, agent.repoId, agent.harness, agent.provider]);
    const row = coverage.get(key) ?? { month, repoId: agent.repoId, harness: agent.harness, provider: agent.provider, ...coverageCounts() };
    const harnessKey = JSON.stringify([agent.harness, agent.provider]);
    const harness = harnessCoverage.get(harnessKey) ?? { harness: agent.harness, provider: agent.provider, ...coverageCounts() };
    for (const counts of [row, harness]) {
      counts.agents++;
      if (matched) counts.matched++;
      if (withTokens) counts.withTokens++;
    }
    coverage.set(key, row);
    harnessCoverage.set(harnessKey, harness);
    const type = agent.declaredType ?? UNKNOWN;
    declared.set(type, (declared.get(type) ?? 0) + 1);
    effective.set(agent.role, (effective.get(agent.role) ?? 0) + 1);
    const evidenceKey = JSON.stringify([agent.role, agent.roleSource]);
    const evidence = roleEvidence.get(evidenceKey) ?? { role: agent.role, source: agent.roleSource, count: 0 };
    evidence.count++;
    roleEvidence.set(evidenceKey, evidence);
    if (agent.reviewWorkload) {
      const { kind, source } = agent.reviewWorkload;
      const key = JSON.stringify([kind, source]);
      const row = workloads.get(key) ?? { kind, source, count: 0 };
      row.count++;
      workloads.set(key, row);
    }
    const modelKey = JSON.stringify([agent.harness, agent.provider, agent.configuredModel]);
    const model = configuredModels.get(modelKey) ?? { harness: agent.harness, provider: agent.provider, model: agent.configuredModel, agents: 0 };
    model.agents++;
    configuredModels.set(modelKey, model);
  }
  const tokens = { agent: emptyTokens(), standalone: emptyTokens(), unresolved: emptyTokens() };
  const unbucketed = { agent: emptyTokens(), standalone: emptyTokens(), unresolved: emptyTokens() };
  const attribution = { standalone: 0, unknownRepo: 0, ambiguousOwner: 0, unknownMachine: 0 };
  const usage = new Map<string, CoverageDimensions & {
    model: string; agentType: string | null; role: AgentObservation["role"]; owner: keyof typeof tokens; events: number; tokens: Tokens;
  }>();
  const checkedRepos = new Set(db.query<{ id: string }, []>("SELECT id FROM repo_history WHERE metadata_scanned = 1")
    .all().map(row => row.id));
  const incompleteMetadata = [...context.registered].some(path => !checkedRepos.has(repos.get(path)!.id));
  type CoverageSession = { session_key: string; repo_id: string | null; machine: string | null;
    agent_key: string | null; attribution: Session["attribution"]; harness: Harness; provider: string;
    session_id: string; claude_cost: string | null; sources: string; metered: number; missing_steps: number;
    first_event_time: string | null };
  const sessions = db.query<CoverageSession, []>(`
    SELECT session_key, repo_id, machine, agent_key, attribution, harness, provider, session_id,
      json_extract(observation, '$.claudeCost') AS claude_cost, json_extract(observation, '$.sources') AS sources,
      EXISTS(SELECT 1 FROM usage_events WHERE usage_events.session_key = sessions.session_key
        AND COALESCE(input, output, cache_read, cache_write, reasoning) IS NOT NULL) AS metered,
      EXISTS(SELECT 1 FROM usage_events WHERE usage_events.session_key = sessions.session_key
        AND COALESCE(input, output, cache_read, cache_write, reasoning) IS NULL) AS missing_steps,
      (SELECT MIN(event_time) FROM usage_events WHERE usage_events.session_key = sessions.session_key) AS first_event_time
    FROM sessions ORDER BY session_key
  `).all();
  const sessionsByKey = new Map(sessions.map(session => [session.session_key, session]));
  const sourcesById = new Map(allSources.map(source => [source.id, source]));
  const sessionCoverage = new Map<string, {
    firstObservedMonth: string | null; harness: Harness; sessions: number; withTokens: number; withMissingCounters: number;
  }>();
  const hasSystem = agents.some(agent => agent.repoId === SYSTEM_REPO_ID) || sessions.some(session => session.repo_id === SYSTEM_REPO_ID);
  const ownerOf = (session: CoverageSession, uncertainEvent = false): keyof typeof tokens => {
    const uncertain = session.attribution === "ambiguous" || session.attribution === "unresolved_worktree" ||
      (session.repo_id !== null && !checkedRepos.has(session.repo_id) && session.attribution === "cwd") || uncertainEvent;
    return uncertain ? "unresolved" : session.agent_key ? "agent" : "standalone";
  };
  const costEstimates: (ClaudeCostEstimate & { sessionId: string; repoId: string | null; owner: keyof typeof tokens })[] = [];
  for (const session of sessions) {
    if (!inScope(session.repo_id)) continue;
    const owner = ownerOf(session);
    if (!session.repo_id) attribution.unknownRepo++;
    if (!session.machine) attribution.unknownMachine++;
    if (session.attribution === "ambiguous") attribution.ambiguousOwner++;
    if (owner === "standalone") attribution.standalone++;
    let firstRecordTime: string | null = null;
    let missingCounters = !!session.missing_steps;
    for (const id of JSON.parse(session.sources) as number[]) {
      const source = sourcesById.get(id)!;
      const state: ParserState = JSON.parse(source.parser_state!);
      if (state.session.id !== session.session_id) continue;
      const time = state.session.forkedFrom ? state.codexStart ?? state.firstTime : state.firstTime;
      if (time && (!firstRecordTime || time < firstRecordTime)) firstRecordTime = time;
      missingCounters ||= sourceHasMissingCounters(session.harness, !!session.metered, source);
    }
    const firstTime = session.metered || session.missing_steps ? session.first_event_time : firstRecordTime;
    const date = firstTime ? day(firstTime) : null;
    if (date === null || inWindow(date)) {
      const firstObservedMonth = date?.slice(0, 7) ?? null;
      const key = JSON.stringify([firstObservedMonth, session.harness]);
      const row = sessionCoverage.get(key) ?? { firstObservedMonth, harness: session.harness, sessions: 0, withTokens: 0, withMissingCounters: 0 };
      row.sessions++;
      row.withTokens += session.metered;
      if (missingCounters) row.withMissingCounters++;
      sessionCoverage.set(key, row);
    }
    if (session.claude_cost !== null) {
      const estimate: ClaudeCostEstimate = JSON.parse(session.claude_cost);
      costEstimates.push({ sessionId: session.session_id, repoId: session.repo_id, owner, ...estimate });
    }
  }
  type ReportEvent = Tokens & { session_key: string; event_time: string | null; model: string;
    provider: string | null; owner_uncertain: number };
  for (const event of db.query<ReportEvent, []>(`
    SELECT session_key, event_time, model, provider, owner_uncertain, input, output, reasoning,
      cache_read AS cacheRead, cache_write AS cacheWrite FROM usage_events ORDER BY session_key, event_key
  `).iterate()) {
    const session = sessionsByKey.get(event.session_key)!;
    if (!inScope(session.repo_id) || !hasCounters(event)) continue;
    const date = event.event_time ? day(event.event_time) : null;
    if (date && !inWindow(date)) continue;
    const owner = ownerOf(session, !!event.owner_uncertain);
    addTokens(date ? tokens[owner] : unbucketed[owner], event);
    const month = date?.slice(0, 7) ?? null;
    const provider = event.provider ?? session.provider;
    const agent = owner === "agent" && session.agent_key ? agentsByKey.get(session.agent_key) : undefined;
    const agentType = agent?.declaredType ?? null;
    const role = agent?.role ?? "unknown";
    const key = JSON.stringify([month, session.repo_id, session.harness, provider, event.model, owner, agentType, role]);
    const row = usage.get(key) ?? {
      month, repoId: session.repo_id, harness: session.harness, provider,
      model: event.model, owner, agentType, role, events: 0, tokens: emptyTokens(),
    };
    row.events++;
    addTokens(row.tokens, event);
    usage.set(key, row);
  }
  context.files.retained = allSources.filter(source => source.status !== "available" && source.parser_version > 0 &&
    (!source.repo_path || inScope(source.repo_identity ?? repos.get(source.repo_path)?.id ?? null))).length;
  return {
    schemaVersion: 2,
    scan: { completedAt: context.completedAt, machine: context.machine, rescan: options.rescan },
    indexPath: context.path,
    window: { since: options.since, timezone: options.timezone },
    scope: { allRepos: !selected.size, repos: [...scopedRepos.values()], systemCoordinator: !selected.size && hasSystem, incompleteMetadata },
    files: context.files,
    inventory: {
      lmStudio: {
        conversations: allSources.filter(source => source.kind === "lmstudio-chat" && source.status === "available").length,
        serverLogs: allSources.filter(source => source.kind === "lmstudio-log" && source.status === "available").length,
      },
    },
    agents: {
      total: cohort, unknownCreationTime, declaredType: Object.fromEntries(declared), effectiveRole: Object.fromEntries(effective),
      roleEvidence: [...roleEvidence.values()], reviewWorkloads: [...workloads.values()], configuredModels: [...configuredModels.values()],
    },
    harnessCoverage: [...harnessCoverage.values()],
    coverage: [...coverage.values()],
    sessionCoverage: [...sessionCoverage.values()],
    attribution: { ...attribution, period: "all-indexed-history" as const },
    tokens,
    unbucketed,
    claudeCostEstimates: { period: "session-lifetime" as const, sessions: costEstimates },
    usage: [...usage.values()],
    warnings: context.warnings,
  };
}

export type UsageReport = Awaited<ReturnType<typeof buildReport>>;
