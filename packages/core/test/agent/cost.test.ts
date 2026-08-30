import { describe, expect, test } from "bun:test";
import {
  CACHE_READ_MULTIPLIER,
  CACHE_WRITE_MULTIPLIER,
  billableInputTokens,
  costOf,
  estimateCost,
  priceCall,
  providerCostMicros,
  resolvePrices,
  type ModelPrices,
} from "../../src/agent/cost";
import type { Usage } from "../../src/events/types";

/**
 * L1 — the bill, in micro-dollars.
 *
 * The first test is the one this file exists for: an implementation that prices
 * `inputTokens` compiles, returns a number, and is seven times too expensive on
 * exactly the turns the cache was supposed to make cheap (§5.16.1).
 */

const prices: ModelPrices = { input: 3, output: 15 };

/** The measured turn from M4.5: 6071 = 5852 read + 216 written + 3 fresh. */
const cachedTurn: Usage = {
  inputTokens: 6_071,
  cacheReadTokens: 5_852,
  cacheWriteTokens: 216,
  outputTokens: 100,
};

describe("estimateCost", () => {
  test("prices a cached turn by its fields, not by inputTokens", () => {
    const micros = estimateCost(cachedTurn, prices);

    // 3×3 + 5852×0.3 + 216×3.75 + 100×15 = 9 + 1755.6 + 810 + 1500
    expect(micros).toBe(4_075);

    // What pricing `inputTokens` would have produced, for contrast.
    const naive = 6_071 * prices.input + 100 * prices.output;
    expect(naive).toBe(19_713);
  });

  test("uses the catalog's own cache rates when it has them", () => {
    const withRates: ModelPrices = { ...prices, cacheRead: 0.5, cacheWrite: 6 };
    // 3×3 + 5852×0.5 + 216×6 + 100×15 = 9 + 2926 + 1296 + 1500
    expect(estimateCost(cachedTurn, withRates)).toBe(5_731);
  });

  test("falls back to the §5.12 multipliers, and says so by staying an estimate", () => {
    const usage: Usage = { inputTokens: 1_000, cacheReadTokens: 800, cacheWriteTokens: 100 };
    const expected =
      100 * prices.input +
      800 * prices.input * CACHE_READ_MULTIPLIER +
      100 * prices.input * CACHE_WRITE_MULTIPLIER;

    expect(estimateCost(usage, prices)).toBe(Math.round(expected));
    expect(costOf(usage, prices).costSource).toBe("estimate");
  });

  test("rounds once, on the whole call", () => {
    // Each field alone rounds to zero; the call does not.
    const usage: Usage = { noCacheTokens: 1, outputTokens: 1 };
    expect(estimateCost(usage, { input: 0.4, output: 0.4 })).toBe(1);
  });
});

describe("billableInputTokens", () => {
  test("prefers what the provider reported", () => {
    expect(billableInputTokens({ inputTokens: 6_071, noCacheTokens: 3 })).toBe(3);
  });

  test("derives the fresh part when only the cache counters arrive", () => {
    expect(billableInputTokens(cachedTurn)).toBe(3);
  });

  test("is the whole input when nothing was cached", () => {
    expect(billableInputTokens({ inputTokens: 500 })).toBe(500);
  });

  test("never goes negative on inconsistent counters", () => {
    expect(billableInputTokens({ inputTokens: 10, cacheReadTokens: 99 })).toBe(0);
  });
});

describe("costOf", () => {
  test("no prices means no cost, which is not the same as zero", () => {
    const priced = costOf({ inputTokens: 1_000, outputTokens: 100 }, undefined);
    expect(priced).toEqual({});
    expect("costMicros" in priced).toBe(false);
  });

  test("a model priced at zero does cost zero", () => {
    // True for a local Ollama and a lie for a company gateway; the difference is
    // whether somebody wrote the price down (§5.16.4).
    expect(costOf({ inputTokens: 1_000 }, { input: 0, output: 0 })).toEqual({
      costMicros: 0,
      costSource: "estimate",
    });
  });
});

describe("resolvePrices", () => {
  test("takes the configured price over the catalog's", () => {
    const configured: ModelPrices = { input: 1, output: 2 };
    const info = { inputPricePerMillion: 30, outputPricePerMillion: 60 };
    expect(resolvePrices(info, configured)).toEqual(configured);
  });

  test("reads the catalog, cache rates included", () => {
    expect(
      resolvePrices({
        inputPricePerMillion: 3,
        outputPricePerMillion: 15,
        cacheReadPricePerMillion: 0.3,
        cacheWritePricePerMillion: 3.75,
      }),
    ).toEqual({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
  });

  test("half a price is no price", () => {
    expect(resolvePrices({ inputPricePerMillion: 3 })).toBeUndefined();
    expect(resolvePrices(null)).toBeUndefined();
    expect(resolvePrices(undefined)).toBeUndefined();
  });
});

describe("providerCostMicros", () => {
  test("reads OpenRouter's own figure", () => {
    expect(providerCostMicros({ cost: 0.0123, is_byok: false })).toBe(12_300);
  });

  /**
   * The bug this test exists for, measured on a live call: `is_byok: false`,
   * `cost: 7.78e-6`, `cost_details.upstream_inference_cost: 7.78e-6` — the same
   * money reported twice. Adding them doubled every bill, and the only symptom
   * was a number that looked plausible (§5.16.2).
   */
  test("does not add the upstream figure on an ordinary account", () => {
    const usage = {
      cost: 0.00000778,
      is_byok: false,
      cost_details: { upstream_inference_cost: 0.00000778 },
    };
    expect(providerCostMicros(usage)).toBe(8);
  });

  test("adds it under BYOK, where it is different money", () => {
    // There `cost` is OpenRouter's fee and the upstream figure is what the
    // user's own key was charged; reading `cost` alone shows the commission.
    const usage = {
      cost: 0.001,
      is_byok: true,
      cost_details: { upstream_inference_cost: 0.004 },
    };
    expect(providerCostMicros(usage)).toBe(5_000);
  });

  test("falls back to the normalised metadata, and never adds from it", () => {
    // That copy drops `is_byok`, so adding would be guessing which billing this
    // is; `cost` alone is right for everyone who is not on BYOK.
    const metadata = {
      openrouter: { usage: { cost: 0.002, costDetails: { upstreamInferenceCost: 0.002 } } },
    };
    expect(providerCostMicros(undefined, metadata)).toBe(2_000);
  });

  test("is undefined for anything that is not a number", () => {
    expect(providerCostMicros(undefined)).toBeUndefined();
    expect(providerCostMicros({}, { openrouter: { usage: {} } })).toBeUndefined();
    expect(providerCostMicros(undefined, { openai: { usage: { cost: 1 } } })).toBeUndefined();
  });
});

describe("priceCall", () => {
  test("the provider's number wins over the catalog's, and is labelled", () => {
    const priced = priceCall(cachedTurn, prices, {
      providerUsage: { cost: 0.009, is_byok: false },
    });
    expect(priced.costMicros).toBe(9_000);
    expect(priced.costSource).toBe("provider");
  });

  test("estimates when the provider says nothing", () => {
    const priced = priceCall(cachedTurn, prices);
    expect(priced.costMicros).toBe(4_075);
    expect(priced.costSource).toBe("estimate");
  });

  test("leaves the counters alone either way", () => {
    expect(priceCall(cachedTurn, undefined)).toEqual(cachedTurn);
  });
});
