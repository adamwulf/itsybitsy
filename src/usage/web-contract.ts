import type { Tokens, UsageFreshness } from "./types";

export const DEFAULT_USAGE_TIMEZONE = "America/Chicago";
export const dimensions = ["harness", "model", "agentType", "role", "repo", "machine", "provider", "owner"] as const;
export type Dimension = typeof dimensions[number];

export interface Bucket {
  events: number;
  missing: number;
  missingInput: number;
  missingOutput: number;
  tokens: Tokens;
}

export interface UsageTotals {
  dated: Bucket;
  undated: Bucket;
}

export interface DatasetCoverage {
  harness: string;
  sessions: number;
  metered_sessions: number;
  sessions_missing_counters: number;
  available_files: number;
  retained_files: number;
  unreadable_files: number;
}

export interface MachineCoverage {
  id: string;
  name: string;
  freshness: UsageFreshness | null;
  status: "ready" | "no-scan" | "no-cache";
  coverage: DatasetCoverage[];
}

export interface WebSession extends UsageTotals {
  key: [string, string];
  repoKey: [string, string] | null;
  sessionId: string;
  machine: string;
  repo: string;
  harness: string;
  lastDay: string | null;
  models: string[];
  providers: string[];
  agentTypes: string[];
  roles: string[];
  owners: string[];
}

export interface WebUsageResult {
  timezone: string;
  totals: UsageTotals;
  daily: (Bucket & { day: string })[];
  breakdown: (UsageTotals & { value: string; label: string })[];
  options: Record<Dimension, { value: string; label: string }[]>;
  sources: MachineCoverage[];
  page: number;
  pages: number;
  sessionCount: number;
  sessionsWithoutEvents: number;
  sessions: WebSession[];
}
