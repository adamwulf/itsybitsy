export type Harness = "claude" | "codex" | "agy";
export type Role = "coordinator" | "manager" | "worker" | "unknown";
export type RoleSource = "coordinator_identity" | "declared_type" | "legacy_worker" | "unknown";
export interface ReviewWorkload {
  kind: "reviewer" | "mixed";
  source: "declared_type" | "assignment_inferred";
}

export interface AgentObservation {
  id: string;
  queueKey: string | null;
  createdAt: string | null;
  archivedAt: string | null;
  archiveTimeSource: "manifest" | "folder" | null;
  archiveTimePrecision?: "millisecond" | "local_second" | null;
  archiveLocalTime?: string | null;
  archiveKey: string | null;
  declaredType: string | null;
  worker: boolean | null;
  role: Role;
  roleSource: RoleSource;
  roleConfidence: "high" | "inferred" | null;
  reviewWorkload?: ReviewWorkload;
  configuredModel: string | null;
  harness: Harness;
  provider: string;
  sessions: Partial<Record<Harness, string>>;
  transcriptSessionId?: string;
  sessionHistory?: { harness: Harness; id: string }[];
  /**
   * An archive of a copy retired once it moved to another machine
   * (`moved.json`): where it went, and the session the move carried, which
   * is counted there.
   */
  movedTo?: { machine: string; sessionId: string | null };
}

export interface SessionObservation {
  id: string;
  parentId: string | null;
  cwd: string | null;
  provider: string | null;
  origin: string | null;
  models: string[];
  /** History copied into this rollout before its own session_meta. */
  forkedFrom?: string | null;
}

export interface ClaudeCostEstimate {
  estimatedUsd: number;
  hasUnknownModelCost: boolean | null;
  /** Most recent transcript timestamp through this cumulative snapshot. */
  through: string | null;
  byModel: { model: string; estimatedUsd: number; cacheWrite5m: number | null; cacheWrite1h: number | null }[];
}

export interface Tokens {
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  reasoning: number | null;
}

/** US dollars at list prices (`src/usage/pricing.ts`). Like `Tokens.input`,
 * `input` includes the cost of cache reads and cache writes. */
export interface Cost {
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
}

export interface UsageFreshness {
  scanCompletedAt: string;
  fetchedAt: string | null;
}

export interface UsageEvent extends Tokens {
  key: string;
  time: string | null;
  model: string;
  /** A cumulative amount with an unknown interval, kept out of dated totals. */
  timeUncertain?: boolean;
  baseline?: boolean;
  provider?: string | null;
  providerVerified?: boolean;
  ownerUncertain?: boolean;
  originSessionId?: string | null;
  claudeResponse?: boolean;
  claudeFinal?: boolean;
  claudeBlocks?: number;
  claudeSnapshots?: string[];
  suppressed?: boolean;
  codexRequest?: boolean;
  turnId?: string | null;
  forkUnverified?: boolean;
  counterRange?: { segment: string; end: Partial<Record<keyof Tokens, number>> };
  counters: Record<string, number>;
}

export interface Diagnostics {
  malformed: number;
  unsupported: number;
  missingCounters: number;
  unverifiedFork?: number;
  ambiguousLastUsage?: number;
}

export const emptyDiagnostics = (): Diagnostics => ({ malformed: 0, unsupported: 0, missingCounters: 0 });

export const UNKNOWN = "unknown";
export const DEFAULT_PROVIDER: Record<Harness, string> = { claude: "anthropic", codex: "unknown", agy: "google" };

export function asObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

export function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function counter(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function utcTime(value: unknown): string | null {
  const raw = asString(value);
  if (!raw) return null;
  const time = new Date(raw);
  return Number.isFinite(time.valueOf()) ? time.toISOString() : null;
}

export function hasCounters(tokens: Tokens): boolean {
  return tokens.input !== null || tokens.output !== null || tokens.cacheRead !== null ||
    tokens.cacheWrite !== null || tokens.reasoning !== null;
}
