import type { Cost, Tokens, UsageFreshness } from "./types";

export const DEFAULT_USAGE_TIMEZONE = "America/Chicago";
export const dimensions = ["harness", "model", "agentType", "role", "repo", "machine", "provider", "owner"] as const;
export type Dimension = typeof dimensions[number];
/** `total` puts all matching dates into one period. */
export const intervals = ["day", "week", "month", "total"] as const;
export type Interval = typeof intervals[number];
/** What the dashboard shows and ranks by: token counts or list-price US dollars. */
export const units = ["tokens", "usd"] as const;
export type Unit = typeof units[number];

const utcDay = (day: string) => new Date(`${day}T00:00:00Z`);
const isoDay = (date: Date) => date.toISOString().slice(0, 10);

/** The first calendar day (YYYY-MM-DD) of the interval that contains `day`.
 * Weeks start on Monday (ISO 8601). The single `total` period is "total". */
export function periodStart(day: string, interval: Interval): string {
  if (interval === "day") return day;
  if (interval === "total") return "total";
  if (interval === "month") return `${day.slice(0, 7)}-01`;
  const date = utcDay(day);
  date.setUTCDate(date.getUTCDate() - (date.getUTCDay() + 6) % 7);
  return isoDay(date);
}

/** Consecutive interval starts have consecutive ordinals, for chart spacing. */
export function periodOrdinal(start: string, interval: Interval): number {
  if (interval === "total") return 0;
  if (interval === "month") return Number(start.slice(0, 4)) * 12 + Number(start.slice(5, 7)) - 1;
  // Day 0 is Thursday 1970-01-01, so Monday-aligned weeks start on days 4, 11, ...
  const day = Math.round(+utcDay(start) / 86_400_000);
  return interval === "week" ? Math.floor((day + 3) / 7) : day;
}

export interface Bucket {
  events: number;
  missing: number;
  missingInput: number;
  missingOutput: number;
  tokens: Tokens;
  /** List-price cost of the events whose model has a price. */
  cost: Cost;
  /** Events with counters whose model has no list price, left out of `cost`. */
  unpriced: number;
}

/** Input plus output in `unit`, for ordering and chart scale. Missing values count as 0. */
export function bucketSize({ tokens, cost }: Bucket, unit: Unit): number {
  const values = unit === "usd" ? cost : tokens;
  return (values.input ?? 0) + (values.output ?? 0);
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
  interval: Interval;
  /** Orders the breakdown and the split series by tokens or by cost. */
  unit: Unit;
  /** When the list prices were checked, and the matching models without one,
   * most events first. */
  pricing: { asOf: string; unpriced: { model: string; events: number }[] };
  totals: UsageTotals;
  /** The chart's series when `split` is set, largest first. A null value
   * combines the series beyond the limit. */
  split: { dimension: Dimension; series: { value: string | null; label: string }[] } | null;
  /** Dated usage per interval, keyed by the interval's first day, in order.
   * With a split, `parts` has one entry per series, null where it has no events. */
  periods: (Bucket & { start: string; parts?: (Bucket | null)[] })[];
  breakdown: (UsageTotals & { value: string; label: string })[];
  options: Record<Dimension, { value: string; label: string }[]>;
  sources: MachineCoverage[];
  page: number;
  pages: number;
  sessionCount: number;
  sessionsWithoutEvents: number;
  sessions: WebSession[];
}
