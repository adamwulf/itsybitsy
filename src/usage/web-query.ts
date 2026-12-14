import { Database } from "bun:sqlite";
import { readPeers, type Peer } from "../peers/store";
import { repoRowKey } from "../tui/row-keys";
import { enumerateUsageSources } from "./peer-cache";
import { eventCost, modelPrice, PRICING_AS_OF } from "./pricing";
import { projectUsageIndex, readUsageFreshness, usageDirectory, type UsageFreshness } from "./snapshot";
import { hasCounters, type Cost, type Tokens } from "./types";
import { bucketSize, DEFAULT_USAGE_TIMEZONE, dimensions, intervals, periodStart, units, type Bucket, type DatasetCoverage,
  type Dimension, type Interval, type MachineCoverage, type Unit, type UsageTotals, type WebSession,
  type WebUsageResult } from "./web-contract";

export const USAGE_PAGE_SIZE = 25;
/** Most chart series. One of them combines the rest when there are more. */
export const USAGE_SERIES_LIMIT = 8;

type Dimensions = Record<Dimension, string>;
/** A row matches a filtered dimension when it has any of the listed values. */
type Filters = Partial<Record<Dimension, string[]>>;
export interface WebUsageQuery {
  filters: Filters;
  start: string | null;
  end: string | null;
  timezone: string;
  group: Dimension;
  interval: Interval;
  split: Dimension | null;
  unit: Unit;
  page: number;
}

export function parseWebUsageQuery(params: URLSearchParams): WebUsageQuery {
  const filters: Filters = {};
  for (const dimension of dimensions) {
    const values = params.getAll(dimension).filter(Boolean);
    if (values.length) filters[dimension] = values;
  }
  const date = (name: "start" | "end") => {
    const value = params.get(name);
    if (!value) return null;
    const parsed = new Date(`${value}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000") ||
        !Number.isFinite(+parsed) || parsed.toISOString().slice(0, 10) !== value) {
      throw new Error(`Enter a valid ${name} date (YYYY-MM-DD).`);
    }
    return value;
  };
  const start = date("start");
  const end = date("end");
  if (start && end && start > end) throw new Error("Start date must be on or before end date.");
  let timezone: string;
  try {
    const timeZone = params.get("timezone")?.trim() || DEFAULT_USAGE_TIMEZONE;
    if (/^[+-]/.test(timeZone)) throw new Error();
    timezone = new Intl.DateTimeFormat("en", { timeZone }).resolvedOptions().timeZone;
  } catch {
    throw new Error("Enter an IANA timezone, such as America/Chicago or UTC.");
  }
  const group = (params.get("group") || "model") as Dimension;
  if (!dimensions.includes(group)) throw new Error("Choose a valid breakdown dimension.");
  const interval = (params.get("interval") || "day") as Interval;
  if (!intervals.includes(interval)) throw new Error("Group by day, week, month, or total.");
  const split = (params.get("split") || null) as Dimension | null;
  if (split && !dimensions.includes(split)) throw new Error("Choose a valid split dimension.");
  const unit = (params.get("unit") || "tokens") as Unit;
  if (!units.includes(unit)) throw new Error("Show tokens or usd.");
  const page = Number(params.get("page") || "1");
  if (!Number.isSafeInteger(page) || page < 1) throw new Error("Enter a positive page number.");
  return { start, end, timezone, group, interval, split, unit, page, filters };
}

const tokenFields = ["input", "output", "cacheRead", "cacheWrite", "reasoning"] as const;
const costFields = ["input", "output", "cacheRead", "cacheWrite"] as const;
const emptyBucket = (): Bucket => ({
  events: 0, missing: 0, missingInput: 0, missingOutput: 0,
  tokens: { input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: null },
  cost: { input: null, output: null, cacheRead: null, cacheWrite: null },
  unpriced: 0,
});
const emptyTotals = (): UsageTotals => ({ dated: emptyBucket(), undated: emptyBucket() });

function addCost(target: Cost, source: Cost): void {
  for (const field of costFields) if (source[field] !== null) target[field] = (target[field] ?? 0) + source[field];
}

function addBucket(target: Bucket, source: Bucket): void {
  target.events += source.events;
  target.missing += source.missing;
  target.missingInput += source.missingInput;
  target.missingOutput += source.missingOutput;
  target.unpriced += source.unpriced;
  for (const field of tokenFields) if (source.tokens[field] !== null) {
    target.tokens[field] = (target.tokens[field] ?? 0) + source.tokens[field];
  }
  addCost(target.cost, source.cost);
}

/** `cost` is null for an event without counters or without a list price. */
function addEvent(bucket: Bucket, tokens: Tokens, cost: Cost | null): void {
  bucket.events++;
  if (tokens.input === null) bucket.missingInput++;
  if (tokens.output === null) bucket.missingOutput++;
  let metered = false;
  for (const field of tokenFields) if (tokens[field] !== null) {
    bucket.tokens[field] = (bucket.tokens[field] ?? 0) + tokens[field];
    metered = true;
  }
  if (!metered) bucket.missing++;
  if (cost) addCost(bucket.cost, cost);
  else if (metered) bucket.unpriced++;
}

type EventRow = Tokens & {
  sessionKey: string;
  sessionId: string;
  harness: string;
  repoId: string | null;
  repoName: string | null;
  repoDisplay: string | null;
  model: string | null;
  provider: string;
  agentType: string | null;
  role: string;
  owner: string;
  eventKey: string | null;
  time: string | null;
};

const EVENTS = `
  SELECT s.session_key AS sessionKey, s.session_id AS sessionId, s.harness,
    s.repo_id AS repoId, r.name AS repoName, r.display_name AS repoDisplay,
    e.event_key AS eventKey, CASE WHEN e.time_uncertain = 0 THEN e.event_time END AS time,
    e.model, COALESCE(e.provider, s.provider) AS provider,
    CASE WHEN s.owner = 'agent' AND COALESCE(e.owner_uncertain, 0) = 0 THEN a.declared_type END AS agentType,
    CASE WHEN s.owner = 'agent' AND COALESCE(e.owner_uncertain, 0) = 0 THEN COALESCE(a.role, 'unknown')
      ELSE 'unknown' END AS role,
    CASE WHEN e.owner_uncertain != 0 THEN 'unresolved' ELSE s.owner END AS owner,
    e.input, e.output, e.cache_read AS cacheRead, e.cache_write AS cacheWrite, e.reasoning
  FROM sessions s
  LEFT JOIN repos r ON r.repo_id = s.repo_id
  LEFT JOIN agents a ON a.agent_key = s.agent_key
  LEFT JOIN usage_events e ON e.session_key = s.session_key
`;

const sessionDetails = ["model", "provider", "agentType", "role", "owner"] as const;
type SessionDetail = typeof sessionDetails[number];
type SessionAggregate = Omit<WebSession, "models" | "providers" | "agentTypes" | "roles" | "owners"> & {
  details: Record<SessionDetail, Set<string>>;
};

const unknown = "unknown";
const localId = "local";
const machineId = (peer: Peer) => `peer:${peer.id}`;

function collectUsage(query: WebUsageQuery, machines: MachineCoverage[]) {
  const dates = new Intl.DateTimeFormat("en", { timeZone: query.timezone, year: "numeric", month: "2-digit", day: "2-digit" });
  const dayOf = (time: string | null) => {
    if (time === null) return null;
    const date = new Date(time);
    if (!Number.isFinite(+date)) return null;
    const parts = dates.formatToParts(date);
    const part = (name: string) => parts.find(value => value.type === name)!.value;
    return `${part("year").padStart(4, "0")}-${part("month")}-${part("day")}`;
  };
  const totals = emptyTotals();
  const days = new Map<string, Bucket>();
  const groups = new Map<string, UsageTotals>();
  // Dated usage per split value and day, filled only when the chart is split.
  const splitDays = new Map<string, Map<string, Bucket>>();
  const sessions: SessionAggregate[] = [];
  const options: Record<Dimension, Map<string, string>> = {
    harness: new Map(), model: new Map(), agentType: new Map(), role: new Map(),
    repo: new Map(), machine: new Map(), provider: new Map(), owner: new Map(),
  };
  const filters = Object.entries(query.filters) as [Dimension, string[]][];
  // Matching metered events per model without a list price.
  const unpricedModels = new Map<string, number>();
  let sessionsWithoutEvents = 0;

  function addSource(db: Database, machine: MachineCoverage): void {
    const { id, name } = machine;
    // Each database has its own session namespace, even when transcripts share IDs.
    const matches = new Map<string, SessionAggregate>();
    for (const row of db.query<EventRow, []>(EVENTS).iterate()) {
      const hasEvent = row.eventKey !== null;
      const repoName = row.repoName === "Unknown repo" ? null : row.repoName;
      const values: Dimensions = {
        harness: row.harness, model: row.model ?? unknown, provider: row.provider,
        agentType: row.agentType ?? unknown, role: row.role, owner: row.owner,
        machine: id, repo: repoName === null ? unknown : repoRowKey(repoName),
      };
      const repoLabel = repoName === null ? "Unknown repo"
        : row.repoDisplay === repoName ? repoName : `${row.repoDisplay} (${repoName})`;
      for (const dimension of dimensions) {
        const value = values[dimension];
        const label = dimension === "repo" ? repoLabel : dimension === "machine" ? name : value;
        if (!options[dimension].has(value) || (dimension === "repo" && query.filters.machine?.includes(id))) {
          options[dimension].set(value, label);
        }
      }
      if (filters.some(([dimension, wanted]) => !wanted.includes(values[dimension]))) continue;
      const day = dayOf(row.time);
      if (day !== null && ((query.start && day < query.start) || (query.end && day > query.end))) continue;
      // No-event sessions have no matching event time. Keep them in all-history coverage.
      if (!hasEvent && (query.start || query.end)) continue;

      let session = matches.get(row.sessionKey);
      if (!session) {
        session = {
          ...emptyTotals(), key: [id, row.sessionKey], repoKey: row.repoId === null ? null : [id, row.repoId],
          sessionId: row.sessionId, machine: name, repo: repoLabel, harness: row.harness, lastDay: null,
          details: { model: new Set(), provider: new Set(), agentType: new Set(), role: new Set(), owner: new Set() },
        };
        matches.set(row.sessionKey, session);
        sessions.push(session);
      }
      for (const field of sessionDetails) session.details[field].add(values[field]);
      if (!hasEvent) {
        sessionsWithoutEvents++;
        continue;
      }
      const period = day === null ? "undated" : "dated";
      const metered = hasCounters(row);
      const price = metered ? modelPrice(values.model, row.provider) : null;
      const cost = price && eventCost(row, price);
      if (metered && !price) unpricedModels.set(values.model, (unpricedModels.get(values.model) ?? 0) + 1);
      addEvent(totals[period], row, cost);
      addEvent(session[period], row, cost);
      const group = values[query.group];
      if (!groups.has(group)) groups.set(group, emptyTotals());
      addEvent(groups.get(group)![period], row, cost);
      if (day !== null) {
        if (!session.lastDay || day > session.lastDay) session.lastDay = day;
        if (!days.has(day)) days.set(day, emptyBucket());
        addEvent(days.get(day)!, row, cost);
        if (query.split) {
          const value = values[query.split];
          if (!splitDays.has(value)) splitDays.set(value, new Map());
          const byDay = splitDays.get(value)!;
          if (!byDay.has(day)) byDay.set(day, emptyBucket());
          addEvent(byDay.get(day)!, row, cost);
        }
      }
    }
  }

  function result(): WebUsageResult {
    // List every paired install, so one without a snapshot is visibly missing
    // instead of absent.
    for (const machine of machines) {
      options.machine.set(machine.id, machine.status === "no-cache" ? `${machine.name} (no snapshot)` : machine.name);
    }
    const label = (dimension: Dimension, value: string) => options[dimension].get(value) ?? value;
    const breakdown = [...groups].map(([value, buckets]) => ({ value, label: label(query.group, value), ...buckets }));
    breakdown.sort((a, b) => bucketSize(b.dated, query.unit) - bucketSize(a.dated, query.unit) ||
      a.label.localeCompare(b.label));
    sessions.sort((a, b) => (b.lastDay ?? "").localeCompare(a.lastDay ?? "") ||
      a.key[0].localeCompare(b.key[0]) || a.key[1].localeCompare(b.key[1]));
    const pages = Math.max(1, Math.ceil(sessions.length / USAGE_PAGE_SIZE));
    const page = Math.min(query.page, pages);
    const offset = (page - 1) * USAGE_PAGE_SIZE;
    const byPeriod = (source: Map<string, Bucket>) => {
      const periods = new Map<string, Bucket>();
      for (const day of [...source.keys()].sort()) {
        const start = periodStart(day, query.interval);
        if (!periods.has(start)) periods.set(start, emptyBucket());
        addBucket(periods.get(start)!, source.get(day)!);
      }
      return periods;
    };
    const periods = byPeriod(days);
    const size = (days: Map<string, Bucket>) =>
      [...days.values()].reduce((sum, bucket) => sum + bucketSize(bucket, query.unit), 0);
    const ranked = [...splitDays].map(([value, days]) => ({
      value, label: label(query.split!, value), days, size: size(days),
    })).sort((a, b) => b.size - a.size || a.label.localeCompare(b.label));
    const named = ranked.length > USAGE_SERIES_LIMIT ? ranked.slice(0, USAGE_SERIES_LIMIT - 1) : ranked;
    const series = named.map(({ value, label, days }) =>
      ({ value: value as string | null, label, periods: byPeriod(days) }));
    const rest = ranked.slice(named.length);
    if (rest.length) {
      const combined = new Map<string, Bucket>();
      for (const { days } of rest) for (const [day, bucket] of days) {
        if (!combined.has(day)) combined.set(day, emptyBucket());
        addBucket(combined.get(day)!, bucket);
      }
      series.push({ value: null, label: `Other (${rest.length})`, periods: byPeriod(combined) });
    }
    const values = (dimension: Dimension) =>
      [...options[dimension]].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label));
    const unpriced = [...unpricedModels].map(([model, events]) => ({ model, events }))
      .sort((a, b) => b.events - a.events || a.model.localeCompare(b.model));
    return {
      timezone: query.timezone, interval: query.interval, unit: query.unit,
      pricing: { asOf: PRICING_AS_OF, unpriced }, totals, breakdown,
      split: query.split ? { dimension: query.split, series: series.map(({ value, label }) => ({ value, label })) } : null,
      periods: [...periods].map(([start, bucket]) => ({
        start, ...bucket, ...(query.split && { parts: series.map(part => part.periods.get(start) ?? null) }),
      })),
      sources: machines.filter(machine => query.filters.machine?.includes(machine.id) ?? true)
        .map(machine => ({
          ...machine, coverage: machine.coverage.filter(row => query.filters.harness?.includes(row.harness) ?? true),
        })),
      options: { harness: values("harness"), model: values("model"), agentType: values("agentType"), role: values("role"),
        repo: values("repo"), machine: values("machine"), provider: values("provider"), owner: values("owner") },
      page, pages, sessionCount: sessions.length, sessionsWithoutEvents,
      sessions: sessions.slice(offset, offset + USAGE_PAGE_SIZE).map(({ details, ...session }) => ({
        ...session, models: [...details.model].sort(), providers: [...details.provider].sort(),
        agentTypes: [...details.agentType].sort(), roles: [...details.role].sort(), owners: [...details.owner].sort(),
      })),
    };
  }

  return { addSource, result };
}

export async function queryWebUsage(query: WebUsageQuery, dir = usageDirectory(), paired = readPeers) {
  const peers = [...new Map((await paired()).map(peer => [peer.id, peer])).values()];
  const sources = await enumerateUsageSources(dir, async () => peers);
  const machines: MachineCoverage[] = [
    { id: localId, name: "This install", freshness: null, status: "no-scan", coverage: [] },
    ...peers.map((peer): MachineCoverage => ({
      id: machineId(peer),
      name: peer.name === "This install" || peers.some(other => other.id !== peer.id && other.name === peer.name)
        ? `${peer.name} (${peer.id.slice(0, 10)})` : peer.name,
      freshness: null, status: "no-cache", coverage: [],
    })),
  ];
  const collector = collectUsage(query, machines);
  const read = (db: Database, machine: MachineCoverage, freshness: UsageFreshness) => {
    machine.freshness = freshness;
    machine.coverage = db.query<DatasetCoverage, []>("SELECT * FROM coverage ORDER BY harness").all();
    machine.status = "ready";
    collector.addSource(db, machine);
  };
  for (const source of sources) {
    if (source.kind === "local") {
      using projection = new Database(":memory:", { strict: true });
      const freshness = await projectUsageIndex(source.indexPath, projection);
      if (freshness) read(projection, machines[0]!, freshness);
    } else {
      const machine = machines.find(machine => machine.id === `peer:${source.peerId}`)!;
      // A sync can replace the file after enumeration. Read the timestamps and
      // the rows from the same open copy.
      using db = new Database(source.snapshotPath, { readonly: true, strict: true });
      db.exec("PRAGMA trusted_schema = OFF; BEGIN");
      const freshness = readUsageFreshness(db);
      if (freshness.fetchedAt) read(db, machine, freshness);
    }
  }
  return collector.result();
}
