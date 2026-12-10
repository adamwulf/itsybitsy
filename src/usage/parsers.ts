import { basename, dirname } from "node:path";
import {
  asObject, asString, counter, hasCounters, UNKNOWN, utcTime,
  type Diagnostics, type Harness, type SessionObservation, type UsageEvent,
} from "./types";

type RecordObject = Record<string, unknown>;
type Counts = Record<string, number>;

export interface ParserState {
  session: SessionObservation;
  model: string;
  turn: string | null;
  codexStart: string | null;
  codexMeta: boolean;
  total: Counts | null;
  knownSinceTotal: Counts;
  knownRequestIds: string[];
}

const UUID_SUFFIX = /([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})(?:_[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})?\.jsonl$/i;
const CODEX_FIELDS = [
  "input_tokens", "output_tokens", "cached_input_tokens", "cache_write_input_tokens",
  "reasoning_output_tokens", "total_tokens",
];
const CODEX_SPLIT_FIELDS = CODEX_FIELDS.slice(0, -1);

export function initialState(harness: Harness, path: string): ParserState {
  const file = basename(path);
  let id = UUID_SUFFIX.exec(file)?.[1] ?? "";
  let parentId = null;
  if (harness === "claude" && basename(dirname(path)) === "subagents") {
    id = file.replace(/\.jsonl$/, "");
    parentId = basename(dirname(dirname(path)));
  } else if (harness === "agy") {
    id = basename(dirname(dirname(dirname(path))));
  }
  return {
    session: { id, parentId, cwd: null, provider: null, origin: null, models: [] },
    model: UNKNOWN, turn: null, codexStart: null, codexMeta: false, total: null, knownSinceTotal: {}, knownRequestIds: [],
  };
}

function counts(value: unknown, fields: string[]): Counts {
  const record = asObject(value);
  const result: Counts = {};
  for (const field of fields) {
    const count = counter(record?.[field]);
    if (count !== null) result[field] = count;
  }
  return result;
}

function noteModel(state: ParserState, model: unknown): string {
  const name = asString(model);
  if (name && name !== "<synthetic>" && !state.session.models.includes(name)) state.session.models.push(name);
  return name && name !== "<synthetic>" ? name : UNKNOWN;
}

function claude(record: RecordObject, state: ParserState, diagnostics: Diagnostics): UsageEvent[] {
  const session = state.session;
  const sessionId = asString(record.sessionId);
  if (!session.parentId) session.id = sessionId ?? session.id;
  session.parentId ??= asString(record.parentSessionId);
  session.cwd ??= asString(record.cwd);
  if (record.type !== "assistant") return [];
  const message = asObject(record.message);
  if (!message) {
    diagnostics.unsupported++;
    return [];
  }
  if (message.model === "<synthetic>") return [];
  const model = noteModel(state, message.model);
  const usage = asObject(message.usage);
  const raw = counts(usage, ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]);
  const reasoning = counter(asObject(usage?.output_tokens_details)?.thinking_tokens);
  if (reasoning !== null) raw.thinking_tokens = reasoning;
  const responseId = asString(message.id);
  const stableId = responseId ? `response:${responseId}` :
    asString(record.requestId) ? `request:${asString(record.requestId)}` : asString(record.uuid);
  const input = raw.input_tokens === undefined ? null :
    raw.input_tokens + (raw.cache_read_input_tokens ?? 0) + (raw.cache_creation_input_tokens ?? 0);
  const event = {
    key: stableId ?? "", time: utcTime(record.timestamp), model, input, output: raw.output_tokens ?? null,
    cacheRead: raw.cache_read_input_tokens ?? null, cacheWrite: raw.cache_creation_input_tokens ?? null,
    reasoning, counters: raw,
  };
  if (!hasCounters(event)) diagnostics.missingCounters++;
  else if (!stableId) diagnostics.unsupported++;
  else return [event];
  return [];
}

function subtract(next: Counts, previous: Counts): Counts {
  const delta: Counts = {};
  for (const [field, value] of Object.entries(next)) {
    if (previous[field] !== undefined && value >= previous[field]!) delta[field] = value - previous[field]!;
  }
  return delta;
}

function sameCounts(left: Counts, right: Counts): boolean {
  return CODEX_FIELDS.every(field => left[field] === right[field]);
}

function anyPositive(value: Counts): boolean {
  return Object.values(value).some(count => count > 0);
}

function codexEvent(
  key: string, time: string | null, model: string, raw: Counts, total: Counts, last: Counts, uncertain = false,
): UsageEvent {
  const counters = { ...raw };
  for (const [key, value] of Object.entries(total)) counters[`total.${key}`] = value;
  for (const [key, value] of Object.entries(last)) counters[`last.${key}`] = value;
  return {
    key, time, model, timeUncertain: uncertain, input: raw.input_tokens ?? null,
    output: raw.output_tokens ?? null, cacheRead: raw.cached_input_tokens ?? null,
    cacheWrite: raw.cache_write_input_tokens ?? null, reasoning: raw.reasoning_output_tokens ?? null, counters,
  };
}

function codex(record: RecordObject, state: ParserState, diagnostics: Diagnostics): UsageEvent[] {
  const payload = asObject(record.payload);
  if (!payload) {
    diagnostics.unsupported++;
    return [];
  }
  const time = utcTime(record.timestamp);
  if (record.type === "session_meta") {
    const id = asString(payload.id) ?? asString(payload.session_id);
    if (state.codexMeta && id !== state.session.id) return [];
    state.codexMeta = true;
    const session = state.session;
    session.id = id ?? session.id;
    session.cwd = asString(payload.cwd) ?? session.cwd;
    session.provider = asString(payload.model_provider);
    const source = asObject(payload.source);
    session.origin = asString(payload.source) ?? (source && Object.keys(source)[0]) ?? null;
    const threadSpawn = asObject(asObject(source?.subagent)?.thread_spawn);
    session.parentId = asString(payload.parent_thread_id) ?? asString(threadSpawn?.parent_thread_id) ??
      asString(payload.parent_session_id);
    session.forkedFrom = asString(payload.forked_from_id) ?? asString(payload.forked_from_thread_id);
    state.codexStart = utcTime(payload.timestamp) ?? time;
    return [];
  }
  if (state.session.forkedFrom && time && state.codexStart && time < state.codexStart) {
    // The inherited cumulative snapshot is the fork's starting balance.
    // A repeated snapshot after the fork can carry the parent's last request.
    if (record.type === "event_msg" && payload.type === "token_count") {
      const total = counts(asObject(payload.info)?.total_token_usage, CODEX_FIELDS);
      if (Object.keys(total).length) state.total = total;
    }
    return [];
  }
  if (record.type === "turn_context") {
    state.model = noteModel(state, payload.model);
    state.turn = asString(payload.turn_id);
    state.session.cwd ??= asString(payload.cwd);
    return [];
  }
  if (record.type === "event_msg" && payload.type === "task_started") {
    const turn = asString(payload.turn_id);
    if (turn !== state.turn) state.model = UNKNOWN;
    state.turn = turn;
    return [];
  }
  if (record.type !== "event_msg" || payload.type !== "token_count") return [];
  const info = asObject(payload.info);
  if (!info) {
    diagnostics.missingCounters++;
    return [];
  }
  const total = counts(info.total_token_usage, CODEX_FIELDS);
  const last = counts(info.last_token_usage, CODEX_FIELDS);
  const model = asString(payload.model) ? noteModel(state, payload.model) : state.model;
  const previous = state.total;
  const hasTotal = Object.keys(total).length > 0;
  const hasLast = Object.keys(last).length > 0;
  if (!CODEX_SPLIT_FIELDS.some(field => last[field] !== undefined || total[field] !== undefined)) {
    diagnostics.missingCounters++;
    return [];
  }
  const eventId = asString(payload.id) ?? JSON.stringify([time, time ? null : state.turn, total, last]);
  if (!hasTotal) {
    if (!time && !asString(payload.id)) {
      diagnostics.unsupported++;
      return [];
    }
    if (state.knownRequestIds.includes(eventId)) return [];
    state.knownRequestIds.push(eventId);
    for (const [field, value] of Object.entries(last)) {
      state.knownSinceTotal[field] = (state.knownSinceTotal[field] ?? 0) + value;
    }
    return [codexEvent(eventId, time, model, last, total, last)];
  }
  if (previous && sameCounts(total, previous)) return [];
  const reset = previous && CODEX_FIELDS.some(field => (total[field] ?? Infinity) < (previous[field] ?? 0));
  const known = state.knownSinceTotal;
  const delta = previous && !reset ? subtract(total, previous) : total;
  const available = Object.keys(known).length ? subtract(delta, { ...Object.fromEntries(CODEX_FIELDS.map(f => [f, 0])), ...known }) : delta;
  state.total = total;
  state.knownSinceTotal = {};
  state.knownRequestIds = [];

  if (hasLast && sameCounts(available, last)) {
    return [codexEvent(eventId, time, model, last, total, last)];
  }
  if (previous && !reset && !hasLast) {
    return [codexEvent(eventId, time, model, available, total, last)];
  }
  // A first snapshot can cover an unknown prefix. A mismatch against the
  // last request can likewise indicate a gap, reset, or forked baseline.
  const events: UsageEvent[] = [];
  const lastFits = hasLast && Object.entries(last).every(([field, value]) => value <= (available[field] ?? Infinity));
  if (lastFits) events.push(codexEvent(eventId, time, model, last, total, last));
  const remainder = lastFits ? subtract(available, { ...Object.fromEntries(CODEX_FIELDS.map(f => [f, 0])), ...last }) : available;
  if (anyPositive(remainder) || events.length === 0) {
    if (!state.session.forkedFrom || previous) {
      events.push({
        ...codexEvent(`interval:${eventId}`, time, UNKNOWN, remainder, total, last, true),
        baseline: !previous,
      });
    }
  }
  return events;
}

function agy(record: RecordObject, state: ParserState, diagnostics: Diagnostics): UsageEvent[] {
  state.session.cwd ??= asString(record.cwd) ?? asString(record.workspace_path);
  if (record.type !== "PLANNER_RESPONSE") return [];
  const step = counter(record.step_index);
  const model = noteModel(state, record.model);
  const raw = counts(record, ["input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens"]);
  const cacheRead = raw.cache_read_tokens ?? null;
  const cacheWrite = raw.cache_write_tokens ?? null;
  // In this transcript shape cache_read_tokens can exceed input_tokens.
  const input = raw.input_tokens === undefined ? null : raw.input_tokens + (cacheRead ?? 0);
  const event = {
    key: `step:${step}`, time: utcTime(record.created_at), model, input,
    output: raw.output_tokens ?? null, cacheRead, cacheWrite, reasoning: null, counters: raw,
  };
  if (!hasCounters(event)) diagnostics.missingCounters++;
  else if (step === null) diagnostics.unsupported++;
  else return [event];
  return [];
}

const parsers = { claude, codex, agy };

export function parseLine(harness: Harness, line: string, state: ParserState, diagnostics: Diagnostics): UsageEvent[] {
  if (!line.trim()) return [];
  let decoded: unknown;
  try {
    decoded = JSON.parse(line);
  } catch {
    diagnostics.malformed++;
    return [];
  }
  const record = asObject(decoded);
  if (!record || !asString(record.type)) {
    diagnostics.unsupported++;
    return [];
  }
  return parsers[harness](record, state, diagnostics);
}

/** Claude logs can emit several content blocks of one response; keep one
 * observation with the most complete counter snapshot and its first time. */
export function mergeEvent(first: UsageEvent, second: UsageEvent): UsageEvent {
  const time = !first.time ? second.time : !second.time ? first.time :
    first.time < second.time ? first.time : second.time;
  const fields = ["input", "output", "cacheRead", "cacheWrite", "reasoning"] as const;
  const preferred = fields.filter(f => first[f] !== null).length > fields.filter(f => second[f] !== null).length ||
    (first.output ?? -1) > (second.output ?? -1) ? first : second;
  const other = preferred === first ? second : first;
  return {
    ...preferred, ...Object.fromEntries(fields.map(field => [field, preferred[field] ?? other[field]])),
    counters: { ...other.counters, ...preferred.counters }, time,
    model: preferred.model === UNKNOWN ? other.model : preferred.model,
  };
}
