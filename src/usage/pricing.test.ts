import { expect, test } from "bun:test";
import { eventCost, LOCAL_PROVIDERS, MODEL_PRICES, modelPrice, pricedModelId, type ModelPrice } from "./pricing";
import type { Tokens } from "./types";

const tokens = (values: Partial<Tokens>): Tokens =>
  ({ input: null, output: null, cacheRead: null, cacheWrite: null, reasoning: null, ...values });
const priced = (model: string, provider = "anthropic") => {
  const price = modelPrice(model, provider);
  if (!price) throw new Error(`${model} has no price`);
  return price;
};

test("input is billed as uncached input plus cache reads and writes, each at its own rate", () => {
  // Claude Opus 5.5: $4 input, $20 output, $0.20 cache reads, $5 5-minute cache writes.
  const cost = eventCost(tokens({ input: 1_000_000, output: 50_000, cacheRead: 600_000, cacheWrite: 100_000, reasoning: 9_000 }),
    priced("claude-opus-5-5"));
  expect(cost.cacheRead).toBeCloseTo(0.12, 10);
  expect(cost.cacheWrite).toBeCloseTo(0.50, 10);
  // 300,000 uncached tokens at $4 plus both cache costs.
  expect(cost.input).toBeCloseTo(1.20 + 0.12 + 0.50, 10);
  // Reasoning is part of output, so it adds nothing.
  expect(cost.output).toBeCloseTo(1.00, 10);
});

test("codex input that includes cached input bills the cached part at the cache-read rate", () => {
  // GPT-6.2 Sol: $2 input, $0.10 cached input, $10 output.
  const cost = eventCost(tokens({ input: 3_000_000, output: 20_000, cacheRead: 2_800_000, cacheWrite: 0 }),
    priced("gpt-6.2-sol", "openai"));
  expect(cost.input).toBeCloseTo(0.40 + 0.28, 10);
  expect(cost.cacheRead).toBeCloseTo(0.28, 10);
  expect(cost.cacheWrite).toBe(0);
  expect(cost.output).toBeCloseTo(0.20, 10);
});

test("the same tokens cost what each model's list price says", () => {
  const usage = tokens({ input: 2_000_000, output: 100_000, cacheRead: 1_500_000, cacheWrite: 200_000 });
  const total = (model: string, provider?: string) => {
    const { input, output } = eventCost(usage, priced(model, provider));
    return input! + output!;
  };
  // Opus 5.5: 300k×$4 + 1.5M×$0.20 + 200k×$5 + 100k×$20.
  expect(total("claude-opus-5-5")).toBeCloseTo(1.20 + 0.30 + 1.00 + 2.00, 10);
  // Fable 5.2: 300k×$8 + 1.5M×$0.20 + 200k×$10 + 100k×$40.
  expect(total("claude-fable-5-2")).toBeCloseTo(2.40 + 0.30 + 2.00 + 4.00, 10);
  // Sonnet 5.5: 300k×$2 + 1.5M×$0.10 + 200k×$2.50 + 100k×$10.
  expect(total("claude-sonnet-5-5")).toBeCloseTo(0.60 + 0.15 + 0.50 + 1.00, 10);
  // GPT-6.2 Sol: 300k×$2 + 1.5M×$0.10 + 200k×$2.50 + 100k×$10.
  expect(total("gpt-6.2-sol", "openai")).toBeCloseTo(0.60 + 0.15 + 0.50 + 1.00, 10);
  // GPT-5.5 has no cache-write premium, and this 2M prompt is past its 272K
  // long-context threshold: 500k×$10 + 1.5M×$1 + 100k×$45.
  expect(total("gpt-5.5", "openai")).toBeCloseTo(5.00 + 1.50 + 4.50, 10);
});

test("a long prompt bills the whole request at the long-context rates", () => {
  const haiku = priced("claude-haiku-5-5");
  // At the threshold the base rates apply: $0.10 input, $0.50 output.
  const base = eventCost(tokens({ input: 100_000, output: 10_000 }), haiku);
  expect(base.input).toBeCloseTo(0.01, 12);
  expect(base.output).toBeCloseTo(0.005, 12);
  // Above it, $0.50 input, $2.50 output, $0.05 cache reads.
  const long = eventCost(tokens({ input: 150_000, output: 10_000, cacheRead: 100_000 }), haiku);
  expect(long.input).toBeCloseTo(50_000 * 0.50 / 1e6 + 100_000 * 0.05 / 1e6, 12);
  expect(long.output).toBeCloseTo(10_000 * 2.50 / 1e6, 12);
  const gpt = priced("gpt-5.5", "openai");
  expect(eventCost(tokens({ input: 272_000 }), gpt).input).toBeCloseTo(272_000 * 5 / 1e6, 10);
  expect(eventCost(tokens({ input: 272_001 }), gpt).input).toBeCloseTo(272_001 * 10 / 1e6, 10);
});

test("missing counters stay missing, and inconsistent cache counts never bill negative input", () => {
  const price = priced("claude-opus-5-5");
  expect(eventCost(tokens({}), price)).toEqual({ input: null, output: null, cacheRead: null, cacheWrite: null });
  // No input count: the reported cache counters still price the input side.
  const cachedOnly = eventCost(tokens({ cacheRead: 1_000_000, output: 1_000_000 }), price);
  expect(cachedOnly.input).toBeCloseTo(0.20, 10);
  expect(cachedOnly.output).toBeCloseTo(20, 10);
  // More cache than input leaves no uncached input.
  expect(eventCost(tokens({ input: 10, cacheRead: 1_000_000 }), price).input).toBeCloseTo(0.20, 10);
  expect(eventCost(tokens({ input: 0, output: 0 }), price)).toEqual({ input: 0, output: 0, cacheRead: null, cacheWrite: null });
});

test("observed model names resolve to their base model's price", () => {
  expect(pricedModelId("claude-haiku-4-5-20251001")).toBe("claude-haiku-4-5");
  expect(pricedModelId("claude-opus-5-5-high")).toBe("claude-opus-5-5");
  expect(pricedModelId("gemini-4-neon-high")).toBe("gemini-4-neon");
  expect(pricedModelId("claude-opus-4-8[1m]")).toBe("claude-opus-4-8");
  expect(pricedModelId("anthropic/claude-sonnet-5-5")).toBe("claude-sonnet-5-5");
  expect(pricedModelId(" GPT-6.2-Sol ")).toBe("gpt-6.2-sol");
  expect(pricedModelId("gpt-5.4-mini")).toBe("gpt-5.4-mini");
  expect(modelPrice("claude-opus-5-5-high", "google")).toBe(MODEL_PRICES["claude-opus-5-5"]!);
  expect(modelPrice("claude-haiku-4-5-20251001", "anthropic")).toBe(MODEL_PRICES["claude-haiku-4-5"]!);
  // A newer model never borrows an older one's price.
  expect(modelPrice("claude-opus-5-7", "anthropic")).toBeNull();
  expect(modelPrice("gpt-reserve", "openai")).toBeNull();
  expect(modelPrice("unknown", "openai")).toBeNull();
  expect(modelPrice("constructor", "openai")).toBeNull();
});

test("models served from this machine are free", () => {
  for (const provider of LOCAL_PROVIDERS) {
    expect(eventCost(tokens({ input: 5_000_000, output: 1_000, cacheRead: 4_000_000 }), priced("qwen/qwen4-35b-a3b", provider)))
      .toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: null });
  }
  expect(modelPrice("google/gemma-4-26b-a4b-qat", "LMStudio")).not.toBeNull();
  expect(modelPrice("google/gemma-4-26b-a4b-qat", "openai")).toBeNull();
});

test("every list price is a sane per-million rate", () => {
  const check = (model: string, rates: Omit<ModelPrice, "longContext">) => {
    for (const rate of [rates.input, rates.output, rates.cacheRead, rates.cacheWrite]) {
      expect(Number.isFinite(rate) && rate > 0).toBe(true);
    }
    // Cache reads are discounted input. Output costs more than input.
    expect(rates.cacheRead).toBeLessThan(rates.input);
    expect(rates.cacheWrite).toBeGreaterThanOrEqual(rates.input);
    expect(rates.output).toBeGreaterThan(rates.input);
    // Rates are per million tokens, not per token.
    expect(rates.input).toBeGreaterThanOrEqual(0.05);
    if (model.startsWith("claude-")) expect(rates.cacheWrite).toBeCloseTo(rates.input * 1.25, 10);
  };
  for (const [model, price] of Object.entries(MODEL_PRICES)) {
    expect(pricedModelId(model)).toBe(model);
    check(model, price);
    if (price.longContext) {
      check(model, price.longContext);
      expect(price.longContext.input).toBeGreaterThan(price.input);
      expect(price.longContext.above).toBeGreaterThan(0);
    }
  }
});

test("the models in recorded usage history have list prices", () => {
  // Observed in local and peer usage snapshots on 2026-12-14.
  const observed: [string, string][] = [
    ["claude-opus-5-5", "anthropic"], ["claude-sonnet-5-5", "anthropic"], ["claude-opus-4-8", "anthropic"],
    ["claude-fable-5-1", "anthropic"], ["claude-fable-5-2", "anthropic"], ["claude-fable-5", "anthropic"],
    ["claude-haiku-4-5-20251001", "anthropic"], ["claude-haiku-5-5", "anthropic"], ["claude-opus-5-5-high", "google"],
    ["gpt-6.3-astra", "openai"], ["gpt-6.2-astra", "openai"], ["gpt-6-astra", "openai"], ["gpt-6.2-sol", "openai"],
    ["gpt-6.1-sol", "openai"], ["gpt-5.6-sol", "openai"], ["gpt-5.6-luna", "openai"], ["gpt-5.5", "openai"],
    ["gpt-5.4-mini", "openai"], ["fugu-ultra", "fugu"], ["gemini-4-neon-high", "google"],
    ["qwen/qwen4-35b-a3b", "lmstudio"], ["recursivesi/flint", "lmstudio"], ["meta/muse-glimmer", "lmstudio"],
  ];
  expect(observed.filter(([model, provider]) => !modelPrice(model, provider))).toEqual([]);
});
