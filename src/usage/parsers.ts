import { basename, dirname } from "node:path";
import {
  asObject, asString, counter, hasCounters, UNKNOWN, utcTime,
  type ClaudeCostEstimate, type Diagnostics, type Harness, type SessionObservation, type Tokens, type UsageEvent,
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
  firstTime?: string;
  archiveIdentitySeen?: boolean;
  foreignClaudeSessions?: SessionObservation[];
  claudeLastTime?: string;
  claudeCost?: ClaudeCostEstimate;
  provider: string | null;
  providerVerified?: boolean;
  segment: string;
  inheritedBalance?: boolean;
  forkBoundarySeen?: boolean;
  checkpointKey?: string;
}

const UUID_SUFFIX = /([a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})(?:_[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})?\.jsonl$/i;
const CODEX_FIELDS = [
  "input_tokens", "output_tokens", "cached_input_tokens", "cache_write_input_tokens",
  "reasoning_output_tokens", "total_tokens",
];
const CODEX_SPLIT_FIELDS = CODEX_FIELDS.slice(0, -1);
const CODEX_TOKEN_KEYS = {
  input: "input_tokens", output: "output_tokens", cacheRead: "cached_input_tokens",
  cacheWrite: "cache_write_input_tokens", reasoning: "reasoning_output_tokens",
} satisfies Record<keyof Tokens, string>;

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
    provider: null, segment: "initial",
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

function usd(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function readClaudeCost(record: RecordObject, through: string | null): ClaudeCostEstimate | null {
  const estimatedUsd = usd(record.totalCostUSD);
  if (estimatedUsd === null) return null;
  const byModel = Object.entries(asObject(record.modelUsage) ?? {}).flatMap(([model, value]) => {
    const usage = asObject(value);
    const estimate = usd(usage?.costUSD);
    return estimate === null ? [] : [{
      model, estimatedUsd: estimate,
      cacheWrite5m: counter(usage?.cacheCreationEphemeral5mInputTokens),
      cacheWrite1h: counter(usage?.cacheCreationEphemeral1hInputTokens),
    }];
  });
  return {
    estimatedUsd, through, byModel,
    hasUnknownModelCost: typeof record.hasUnknownModelCost === "boolean" ? record.hasUnknownModelCost : null,
  };
}

function claude(record: RecordObject, state: ParserState, diagnostics: Diagnostics, archiveSessionId?: string): UsageEvent[] {
  const session = state.session;
  const sessionId = asString(record.sessionId);
  const own = !archiveSessionId || archiveSessionId === sessionId;
  if (own) {
    if (!session.id && !session.parentId) session.id = sessionId ?? "";
    session.parentId ??= asString(record.parentSessionId);
    session.cwd ??= asString(record.cwd);
  } else if (sessionId) {
    const foreign = state.foreignClaudeSessions ??= [];
    let observation = foreign.find(item => item.id === sessionId);
    if (!observation) {
      observation = { id: sessionId, cwd: null, parentId: null, provider: null, origin: null, models: [] };
      foreign.push(observation);
    }
    observation.cwd ??= asString(record.cwd);
    observation.parentId ??= asString(record.parentSessionId);
  }
  if (record.type === "cost-state") {
    // Forked or copied transcripts can contain a parent's lifetime snapshot.
    const estimate = sessionId === session.id ? readClaudeCost(record, state.claudeLastTime ?? null) : null;
    if (estimate) state.claudeCost = estimate;
    return [];
  }
  if (record.type !== "assistant") return [];
  const message = asObject(record.message);
  if (!message || (archiveSessionId && !sessionId)) {
    diagnostics.unsupported++;
    return [];
  }
  if (message.model === "<synthetic>") return [];
  const model = own ? noteModel(state, message.model) : asString(message.model) ?? UNKNOWN;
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
    reasoning, counters: raw, claudeResponse: true,
    claudeFinal: !!asString(message.stop_reason), claudeBlocks: 1,
    claudeSnapshots: [JSON.stringify([record.apiBlockIndex, record.uuid, message.stop_reason, raw])],
    originSessionId: !archiveSessionId && session.parentId && sessionId === session.parentId ? session.id : sessionId,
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

function anyPositive(value: Counts): boolean {
  return Object.values(value).some(count => count > 0);
}

function codexEvent(
  state: ParserState, key: string, time: string | null, model: string, raw: Counts, total: Counts, last: Counts,
  uncertain = false, rangeEnd = total,
): UsageEvent {
  const counters = { ...raw };
  for (const [key, value] of Object.entries(total)) counters[`total.${key}`] = value;
  for (const [key, value] of Object.entries(last)) counters[`last.${key}`] = value;
  const end: Partial<Record<keyof Tokens, number>> = {};
  for (const name of Object.keys(CODEX_TOKEN_KEYS) as (keyof Tokens)[]) {
    const field = CODEX_TOKEN_KEYS[name];
    if (rangeEnd[field] !== undefined && raw[field] !== undefined) end[name] = rangeEnd[field];
  }
  return {
    key, time, model, timeUncertain: uncertain, input: raw.input_tokens ?? null,
    output: raw.output_tokens ?? null, cacheRead: raw.cached_input_tokens ?? null,
    cacheWrite: raw.cache_write_input_tokens ?? null, reasoning: raw.reasoning_output_tokens ?? null, counters,
    provider: uncertain ? UNKNOWN : state.provider ?? UNKNOWN,
    providerVerified: state.providerVerified,
    turnId: state.turn,
    forkUnverified: state.session.forkedFrom ? !state.inheritedBalance && !state.forkBoundarySeen : undefined,
    counterRange: Object.keys(end).length ? { segment: state.segment, end } : undefined,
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
    state.provider = session.provider;
    const source = asObject(payload.source);
    session.origin = asString(payload.source) ?? (source && Object.keys(source)[0]) ?? null;
    const threadSpawn = asObject(asObject(source?.subagent)?.thread_spawn);
    session.parentId = asString(payload.parent_thread_id) ?? asString(threadSpawn?.parent_thread_id) ??
      asString(payload.parent_session_id);
    session.forkedFrom = asString(payload.forked_from_id) ?? asString(payload.forked_from_thread_id);
    state.codexStart = utcTime(payload.timestamp) ?? time;
    if (session.forkedFrom) state.firstTime = state.codexStart ?? undefined;
    return [];
  }
  if (state.session.forkedFrom && time && state.codexStart && time < state.codexStart) {
    // The inherited cumulative snapshot is the fork's starting balance.
    // A repeated snapshot after the fork can carry the parent's last request.
    if (record.type === "event_msg" && payload.type === "token_count") {
      const total = counts(asObject(payload.info)?.total_token_usage, CODEX_FIELDS);
      if (Object.keys(total).length) {
        state.total = { ...state.total, ...total };
        state.inheritedBalance = true;
      }
    }
    return [];
  }
  if (record.type === "turn_context") {
    state.model = noteModel(state, payload.model);
    state.turn = asString(payload.turn_id);
    state.session.cwd ??= asString(payload.cwd);
    return [];
  }
  if (record.type === "event_msg" && (payload.type === "task_started" || payload.type === "turn_started")) {
    const turn = asString(payload.turn_id);
    if (turn !== state.turn) state.model = UNKNOWN;
    state.turn = turn;
    return [];
  }
  if (record.type === "event_msg" && payload.type === "model_reroute") {
    state.model = noteModel(state, payload.to_model);
    return [];
  }
  if (record.type === "event_msg" && payload.type === "thread_settings_applied") {
    const owner = asString(payload.thread_id);
    if (owner && owner !== state.session.id) return [];
    if (owner && state.session.forkedFrom) state.forkBoundarySeen = true;
    const settings = asObject(payload.thread_settings);
    const provider = asString(settings?.model_provider_id);
    if (provider) {
      state.provider = provider;
      state.providerVerified = true;
    }
    if (asString(settings?.model)) state.model = noteModel(state, settings?.model);
    return [];
  }
  if (record.type === "token_usage_record") {
    const thread = asString(payload.thread_id);
    const request = asString(payload.response_id);
    if (thread && thread !== state.session.id) return [];
    const usage = counts(payload.usage, CODEX_FIELDS);
    if (!request || !thread || !CODEX_SPLIT_FIELDS.some(field => usage[field] !== undefined)) {
      diagnostics.unsupported++;
      return [];
    }
    const checkpoint = counts(payload.thread_token_usage, CODEX_FIELDS);
    const model = asString(payload.model) ? noteModel(state, payload.model) : state.model;
    const event = codexEvent(state, `response:${request}`, time, model, usage, checkpoint, {});
    if (event.counterRange) event.counterRange.segment = "owned-responses";
    return [{ ...event, codexRequest: true, forkUnverified: false }];
  }
  if (record.type !== "event_msg" || payload.type !== "token_count") return [];
  const info = asObject(payload.info);
  if (!info) {
    if (!asObject(payload.rate_limits)) diagnostics.missingCounters++;
    return [];
  }
  const total = counts(info.total_token_usage, CODEX_FIELDS);
  const last = counts(info.last_token_usage, CODEX_FIELDS);
  const model = asString(payload.model) ? noteModel(state, payload.model) : state.model;
  const previous = state.total;
  const hasTotal = Object.keys(total).length > 0;
  if (!CODEX_SPLIT_FIELDS.some(field => last[field] !== undefined || total[field] !== undefined)) {
    diagnostics.missingCounters++;
    return [];
  }
  const recordedRequest = asString(payload.response_id) ?? asString(payload.id);
  const stamp = asString(record.timestamp);
  const eventId = recordedRequest ? `response:${recordedRequest}` :
    JSON.stringify(stamp ? [stamp] : [state.turn, record.ordinal ?? null, total, last]);
  if (hasTotal) state.checkpointKey = eventId;
  if (!hasTotal) {
    if (!recordedRequest) {
      diagnostics.unsupported++;
      return [];
    }
    if (state.knownRequestIds.includes(eventId)) return [];
    state.knownRequestIds.push(eventId);
    for (const [field, value] of Object.entries(last)) {
      state.knownSinceTotal[field] = (state.knownSinceTotal[field] ?? 0) + value;
    }
    return [codexEvent(state, eventId, time, model, last, total, last)];
  }
  const previouslyIdentified = !!recordedRequest && state.knownRequestIds.includes(eventId);
  const omittedLast = !!recordedRequest && !previouslyIdentified &&
    CODEX_SPLIT_FIELDS.some(field => total[field] === undefined && last[field] !== undefined);
  if (!omittedLast && previous && CODEX_SPLIT_FIELDS.every(field =>
    total[field] === undefined || previous[field] === total[field])) {
    if (CODEX_SPLIT_FIELDS.some(field => total[field] === undefined && (last[field] ?? 0) > 0)) {
      diagnostics.ambiguousLastUsage = (diagnostics.ambiguousLastUsage ?? 0) + 1;
    }
    return [];
  }
  // Codex updates the UI's total_tokens directly for compaction and full
  // context windows. Such estimates have no provider input or output split.
  if (total.total_tokens && CODEX_SPLIT_FIELDS.every(field => !total[field]) && !anyPositive(last)) return [];
  const reset = previous && CODEX_SPLIT_FIELDS.some(field => (total[field] ?? Infinity) < (previous[field] ?? 0));
  if (reset) state.segment = `reset:${eventId}`;
  const known = state.knownSinceTotal;
  const starts = previous && !reset ? previous : {};
  const delta = subtract(total, { ...Object.fromEntries(CODEX_FIELDS.map(field => [field, 0])), ...starts });
  const available = Object.keys(known).length ? subtract(delta, { ...Object.fromEntries(CODEX_FIELDS.map(f => [f, 0])), ...known }) : delta;
  state.total = { ...starts, ...total };
  state.knownSinceTotal = Object.fromEntries(Object.entries(known).filter(([field]) => total[field] === undefined));
  const events: UsageEvent[] = [];
  const measured = Object.fromEntries(Object.entries(last).filter(([field, value]) =>
    available[field] !== undefined && value <= available[field]));
  const coherent = CODEX_SPLIT_FIELDS.every(field =>
    last[field] === undefined || available[field] === undefined || last[field] <= available[field]);
  const corroborated = coherent && CODEX_SPLIT_FIELDS.some(field => (measured[field] ?? 0) > 0 &&
    (!state.session.forkedFrom || previous?.[field] !== undefined));
  if (omittedLast || corroborated) {
    for (const [field, value] of Object.entries(last)) {
      if (total[field] === undefined) measured[field] = value;
    }
  } else if (CODEX_SPLIT_FIELDS.some(field => total[field] === undefined && (last[field] ?? 0) > 0)) {
    diagnostics.ambiguousLastUsage = (diagnostics.ambiguousLastUsage ?? 0) + 1;
  }
  if (state.session.forkedFrom && previous && !recordedRequest && !corroborated) {
    for (const field of CODEX_SPLIT_FIELDS) if (previous[field] === undefined) delete measured[field];
  }
  if (recordedRequest && !previouslyIdentified) {
    state.knownRequestIds.push(eventId);
    if (state.knownRequestIds.length > 256) state.knownRequestIds.shift();
  }
  for (const [field, value] of Object.entries(measured)) {
    if (total[field] === undefined) state.knownSinceTotal[field] = (state.knownSinceTotal[field] ?? 0) + value;
  }
  if (state.session.forkedFrom && !state.inheritedBalance && !previous) {
    // Without a boundary the first last-usage value can come from the parent.
    // Canonical reconciliation can still recognize it using the parent rollout.
    if (CODEX_SPLIT_FIELDS.some(field => measured[field] !== undefined)) {
      events.push(codexEvent(state, eventId, time, model, measured, total, last));
    }
    if (!events.length || (state.forkBoundarySeen && Object.entries(total).some(([field, value]) =>
      CODEX_SPLIT_FIELDS.includes(field) && value > (measured[field] ?? 0)))) {
      diagnostics.unverifiedFork = (diagnostics.unverifiedFork ?? 0) + 1;
    }
    return events;
  }
  if (CODEX_SPLIT_FIELDS.some(field => measured[field] !== undefined)) {
    events.push(codexEvent(state, eventId, time, model, measured, total, last));
  }
  const gapEnd = subtract(total, { ...Object.fromEntries(CODEX_FIELDS.map(field => [field, 0])), ...measured });
  const remainder = subtract(available, { ...Object.fromEntries(CODEX_FIELDS.map(field => [field, 0])), ...measured });
  if (state.session.forkedFrom && !reset) {
    let unknown = false;
    for (const field of CODEX_SPLIT_FIELDS) {
      if (previous?.[field] === undefined) {
        if ((remainder[field] ?? 0) > 0) unknown = true;
        delete remainder[field];
      }
    }
    if (unknown) diagnostics.unverifiedFork = (diagnostics.unverifiedFork ?? 0) + 1;
  }
  if (anyPositive(remainder) || events.length === 0) {
    events.push({
      ...codexEvent(state, `interval:${eventId}`, time, UNKNOWN, remainder, total, last, true, gapEnd),
      baseline: !previous,
    });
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
  const input = raw.input_tokens !== undefined && cacheRead !== null && !cacheWrite
    ? raw.input_tokens + cacheRead : null;
  const event = {
    key: `step:${step}`, time: utcTime(record.created_at), model, input,
    output: raw.output_tokens ?? null, cacheRead, cacheWrite, reasoning: null, counters: raw,
  };
  if (!hasCounters(event)) diagnostics.missingCounters++;
  if (step === null) {
    diagnostics.unsupported++;
    return [];
  }
  return [event];
}

const parsers = { claude, codex, agy };

export function parseLine(
  harness: Harness, line: string, state: ParserState, diagnostics: Diagnostics, archiveSessionId?: string,
): UsageEvent[] {
  state.checkpointKey = undefined;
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
  const own = harness !== "claude" || !archiveSessionId || asString(record.sessionId) === archiveSessionId;
  if (harness === "claude" && archiveSessionId && own) state.archiveIdentitySeen = true;
  const time = utcTime(record.timestamp ?? record.created_at);
  if (own && time) {
    if ((!state.session.forkedFrom || !state.codexStart || time >= state.codexStart) &&
        (!state.firstTime || time < state.firstTime)) state.firstTime = time;
    if (harness === "claude" && (!state.claudeLastTime || time > state.claudeLastTime)) state.claudeLastTime = time;
  }
  return parsers[harness](record, state, diagnostics, archiveSessionId);
}

/** Claude logs can emit several content blocks of one response; keep one
 * observation with the most complete counter snapshot and its first time. */
export function mergeEvent(first: UsageEvent, second: UsageEvent, prefer?: "first" | "second"): UsageEvent {
  if (first.suppressed || second.suppressed) {
    return prefer === "first" ? first : prefer === "second" ? second : first.suppressed ? first : second;
  }
  const fields = ["input", "output", "cacheRead", "cacheWrite", "reasoning"] as const;
  const preferred = !!first.codexRequest !== !!second.codexRequest ? first.codexRequest ? first : second :
    first.baseline !== second.baseline ? first.baseline ? second : first :
    prefer ? prefer === "first" ? first : second :
    fields.filter(f => first[f] !== null).length > fields.filter(f => second[f] !== null).length ||
      (first.output ?? -1) > (second.output ?? -1) ? first : second;
  const other = preferred === first ? second : first;
  const time = prefer ? preferred.time : !first.time ? second.time : !second.time ? first.time :
    first.time < second.time ? first.time : second.time;
  if (first.claudeResponse && second.claudeResponse) {
    const counters = { ...other.counters, ...preferred.counters };
    if (!prefer && first.output !== null && second.output !== null) counters.output_tokens = Math.max(first.output, second.output);
    return {
      ...preferred, time, counters, model: preferred.model === UNKNOWN ? other.model : preferred.model,
      input: counters.input_tokens === undefined ? null :
        counters.input_tokens + (counters.cache_read_input_tokens ?? 0) + (counters.cache_creation_input_tokens ?? 0),
      output: counters.output_tokens ?? null, cacheRead: counters.cache_read_input_tokens ?? null,
      cacheWrite: counters.cache_creation_input_tokens ?? null, reasoning: counters.thinking_tokens ?? null,
      claudeFinal: first.claudeFinal || second.claudeFinal,
      ownerUncertain: first.ownerUncertain || second.ownerUncertain,
    };
  }
  const knownProvider = first.providerVerified !== second.providerVerified ? (first.providerVerified ? first.provider : second.provider) :
    first.provider && second.provider && first.provider !== UNKNOWN && second.provider !== UNKNOWN && first.provider !== second.provider
      ? UNKNOWN : preferred.provider === UNKNOWN || !preferred.provider ? other.provider : preferred.provider;
  return {
    ...preferred, ...Object.fromEntries(fields.map(field => [field, preferred[field] ?? other[field]])),
    counters: { ...other.counters, ...preferred.counters }, time,
    model: preferred.model === UNKNOWN ? other.model : preferred.model,
    provider: knownProvider, providerVerified: first.providerVerified || second.providerVerified,
    codexRequest: first.codexRequest || second.codexRequest,
  };
}
