import type { Cost, Tokens } from "./types";

/** List prices in US dollars per million tokens. */
export interface Rates {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ModelPrice extends Rates {
  /** Rates for a whole request whose prompt is larger than `above` tokens.
   * The prompt is the event's input, which includes cache reads and writes. */
  longContext?: Rates & { above: number };
}

/** The date the list prices below were checked. Shown on the dashboard. */
export const PRICING_AS_OF = "2026-12-14";

const perMillion = 1_000_000;

/** Anthropic bills a cache write at 1.25x input for the 5-minute TTL and 2x for
 * the 1-hour TTL. Usage events record only the total written, so every write
 * uses the 5-minute rate, a lower bound when a session used the 1-hour cache.
 * Cache reads are per model, because newer models discount them below 0.1x. */
const anthropic = (input: number, output: number, cacheRead: number): ModelPrice =>
  ({ input, output, cacheRead, cacheWrite: input * 1.25 });

/** OpenAI's GPT-6 models bill cache writes at 1.25x input. Earlier models
 * bill no write premium, so a write costs the same as ordinary input. */
const gpt6 = (input: number, output: number, cacheRead: number): ModelPrice =>
  ({ input, output, cacheRead, cacheWrite: input * 1.25 });
const gpt5 = (input: number, output: number, cacheRead: number): ModelPrice =>
  ({ input, output, cacheRead, cacheWrite: input });

/**
 * Standard-tier list prices, keyed by model id, in USD per million tokens.
 * Batch, priority, fast-mode, regional and subscription pricing are not modeled.
 * Add a model here when the dashboard lists it under "No list price".
 *
 * Sources, checked 2026-12-14:
 * - Anthropic: platform.claude.com pricing, as captured in the Claude API
 *   reference of 2026-11-03 (Opus 5.5 $4/$20 with $0.20 cache reads, Fable 5.2
 *   $8/$40 with $0.20 reads and $10 5-minute writes, and so on). Haiku 5.5's
 *   cache rates are not published there; they use the standard 0.1x and 1.25x.
 * - OpenAI: developers.openai.com model pages and pricing, through
 *   third-party mirrors (OpenRouter, LLM Gateway, pricing trackers), because
 *   openai.com was unreachable from the build machine. Long-context tiers are
 *   included only where a source published one.
 * - Sakana (Fugu): console.sakana.ai/pricing.
 * - Google: Vertex AI generative AI pricing (global endpoint).
 */
export const MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  // Anthropic
  "claude-fable-5-2": anthropic(8, 40, 0.20),
  "claude-mythos-5-2": anthropic(8, 40, 0.20),
  "claude-fable-5-1": anthropic(10, 50, 0.25),
  "claude-mythos-5-1": anthropic(10, 50, 0.25),
  "claude-fable-5": anthropic(10, 50, 1),
  "claude-mythos-5": anthropic(10, 50, 1),
  "claude-opus-5-5": anthropic(4, 20, 0.20),
  "claude-opus-5": anthropic(5, 25, 0.50),
  "claude-opus-4-8": anthropic(5, 25, 0.50),
  "claude-opus-4-7": anthropic(5, 25, 0.50),
  "claude-opus-4-6": anthropic(5, 25, 0.50),
  "claude-sonnet-5-5": anthropic(2, 10, 0.10),
  "claude-sonnet-5": anthropic(2, 10, 0.20),
  "claude-sonnet-4-6": anthropic(3, 15, 0.30),
  "claude-haiku-5-5": { ...anthropic(0.10, 0.50, 0.01), longContext: { ...anthropic(0.50, 2.50, 0.05), above: 100_000 } },
  "claude-haiku-4-5": anthropic(1, 5, 0.10),
  // OpenAI
  "gpt-6.3-astra": gpt6(8, 40, 0.40),
  "gpt-6.2-astra": gpt6(8, 40, 0.40),
  "gpt-6-astra": gpt6(10, 50, 1),
  "gpt-6.2-sol": gpt6(2, 10, 0.10),
  "gpt-6.1-sol": gpt6(2, 10, 0.10),
  "gpt-5.6-sol": gpt5(5, 30, 0.50),
  "gpt-5.6-luna": gpt5(0.20, 1.20, 0.02),
  "gpt-5.5": { ...gpt5(5, 30, 0.50), longContext: { ...gpt5(10, 45, 1), above: 272_000 } },
  "gpt-5.4-mini": gpt5(0.75, 4.50, 0.075),
  // Sakana
  "fugu-ultra": { ...gpt5(5, 30, 0.50), longContext: { ...gpt5(10, 45, 1), above: 272_000 } },
  // Google
  "gemini-4-neon": { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 3.75 },
};

/** Providers that run models on this machine. Their tokens cost nothing. */
export const LOCAL_PROVIDERS: ReadonlySet<string> = new Set(["lmstudio", "lm-studio", "ollama"]);
const LOCAL: ModelPrice = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/** The price-table key for an observed model name. Dated snapshots
 * (`claude-haiku-4-5-20251001`), effort-suffixed aliases (`gemini-4-neon-high`)
 * and Claude Code's `[1m]` context marker share their base model's price. */
export function pricedModelId(model: string): string {
  const name = model.trim().toLowerCase().replace(/\[1m\]$/, "").replace(/^(anthropic|openai|google|sakana)\//, "");
  if (Object.hasOwn(MODEL_PRICES, name)) return name;
  return name.replace(/-\d{8}$/, "").replace(/-(minimal|low|medium|high|xhigh|max)$/, "");
}

/** The list price of a model, or null when it has none in the table. */
export function modelPrice(model: string, provider: string): ModelPrice | null {
  if (LOCAL_PROVIDERS.has(provider.toLowerCase())) return LOCAL;
  const id = pricedModelId(model);
  return Object.hasOwn(MODEL_PRICES, id) ? MODEL_PRICES[id]! : null;
}

/**
 * The list-price cost of one usage event. Normalized input already includes
 * cache reads and writes (`parsers.ts`), so only the rest of it is billed at the
 * input rate, and the input cost includes both cache costs. A missing counter
 * stays null. An event without an input count still prices its cache counters.
 */
export function eventCost(tokens: Tokens, price: ModelPrice): Cost {
  const rates = price.longContext && tokens.input !== null && tokens.input > price.longContext.above
    ? price.longContext : price;
  const usd = (count: number | null, rate: number) => count === null ? null : count * rate / perMillion;
  const cacheRead = usd(tokens.cacheRead, rates.cacheRead);
  const cacheWrite = usd(tokens.cacheWrite, rates.cacheWrite);
  const cached = cacheRead === null && cacheWrite === null ? null : (cacheRead ?? 0) + (cacheWrite ?? 0);
  // A harness that reports more cache than input leaves no uncached input.
  const uncached = tokens.input === null ? null
    : Math.max(0, tokens.input - (tokens.cacheRead ?? 0) - (tokens.cacheWrite ?? 0));
  const input = uncached === null ? cached : usd(uncached, rates.input)! + (cached ?? 0);
  return { input, output: usd(tokens.output, rates.output), cacheRead, cacheWrite };
}
