import type { CostSource, Usage } from "../events/types";
import type { ModelInfo } from "../providers/capabilities";

/**
 * What a call cost, in micro-dollars.
 *
 * Two sources, and the label says which one answered: the provider's figure
 * when it sends one, our own arithmetic when it does not. A total mixing the
 * two is reported as an estimate.
 *
 * Everything here is integer micro-dollars. Prices are per million tokens, so
 * `tokens × pricePerMillion` is already micro-dollars: nothing here divides.
 */

/** USD per million tokens: the unit models.dev publishes and config copies. */
export interface ModelPrices {
  input: number;
  output: number;
  /**
   * Absent means "derive it from `input`" — the result is still an estimate.
   * Undefined too: the config schema's prices are this type, and parse to it.
   */
  cacheRead?: number | undefined;
  cacheWrite?: number | undefined;
}

/** Vendor-independent ratios, used only when a rate is missing. */
export const CACHE_READ_MULTIPLIER = 0.1;
export const CACHE_WRITE_MULTIPLIER = 1.25;

/**
 * The part of the input billed at the full rate: `noCacheTokens` when the
 * provider reports it, otherwise `inputTokens` minus the cache reads and
 * writes. Never `inputTokens` alone: it includes the cache reads and writes,
 * which are priced separately. Without the subtraction, a provider that
 * reports cache counters but no `noCacheTokens` would be billed for its output
 * alone.
 */
export function billableInputTokens(usage: Usage): number {
  if (usage.noCacheTokens !== undefined) return usage.noCacheTokens;
  if (usage.inputTokens === undefined) return 0;
  const cached = (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
  return Math.max(0, usage.inputTokens - cached);
}

/** Micro-dollars for one call, priced field by field. */
export function estimateCost(usage: Usage, prices: ModelPrices): number {
  const cacheRead = prices.cacheRead ?? prices.input * CACHE_READ_MULTIPLIER;
  const cacheWrite = prices.cacheWrite ?? prices.input * CACHE_WRITE_MULTIPLIER;

  return Math.round(
    billableInputTokens(usage) * prices.input +
      (usage.cacheReadTokens ?? 0) * cacheRead +
      (usage.cacheWriteTokens ?? 0) * cacheWrite +
      (usage.outputTokens ?? 0) * prices.output,
  );
}

/**
 * The cost fields for one call, or nothing at all: without a price there is no
 * `costMicros`, and a front end prints `—`. Zero would be true for a local
 * Ollama and a lie for a company gateway; only the price's author knows which.
 */
export function costOf(usage: Usage, prices: ModelPrices | undefined): Usage {
  if (prices === undefined) return {};
  return { costMicros: estimateCost(usage, prices), costSource: "estimate" };
}

/**
 * Prices for a model: the configured price when there is one, else the catalog
 * price. The configured price is the bill this user receives; the catalog is a
 * public list price for a model of that name. Reversing the order would leave
 * the configured price unused.
 */
export function resolvePrices(
  info: ModelInfo | null | undefined,
  // Written out rather than `ModelPrices`, because what a caller has in hand is
  // a parsed config object, whose optional fields are `number | undefined`.
  configured?: {
    input: number;
    output: number;
    cacheRead?: number | undefined;
    cacheWrite?: number | undefined;
  },
): ModelPrices | undefined {
  if (configured !== undefined) {
    const prices: ModelPrices = { input: configured.input, output: configured.output };
    if (configured.cacheRead !== undefined) prices.cacheRead = configured.cacheRead;
    if (configured.cacheWrite !== undefined) prices.cacheWrite = configured.cacheWrite;
    return prices;
  }
  if (info?.inputPricePerMillion === undefined || info.outputPricePerMillion === undefined) {
    return undefined;
  }

  const prices: ModelPrices = {
    input: info.inputPricePerMillion,
    output: info.outputPricePerMillion,
  };
  if (info.cacheReadPricePerMillion !== undefined) prices.cacheRead = info.cacheReadPricePerMillion;
  if (info.cacheWritePricePerMillion !== undefined) {
    prices.cacheWrite = info.cacheWritePricePerMillion;
  }
  return prices;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * What OpenRouter says the call cost, in micro-dollars, or undefined.
 *
 * `upstream_inference_cost` is added to `cost` only when `is_byok` is true. On
 * an ordinary account it equals `cost`, so adding it doubles the bill. Under
 * BYOK `cost` is the OpenRouter routing fee and `upstream` is what the user's
 * own key paid the vendor: only their sum is the real spend. The BYOK branch is
 * not verified; the tests check only that it sums when the flag is set.
 *
 * `is_byok` is read from `usage.raw`, because the normalised `providerMetadata`
 * copy drops it. That copy is a fallback and never adds `upstream`.
 */
export function providerCostMicros(providerUsage: unknown, metadata?: unknown): number | undefined {
  const raw = asRecord(providerUsage);
  const cost = asNumber(raw?.cost);

  if (raw !== null && cost !== undefined) {
    const upstream = asNumber(asRecord(raw.cost_details)?.upstream_inference_cost) ?? 0;
    return Math.round((cost + (raw.is_byok === true ? upstream : 0)) * 1_000_000);
  }

  // No raw block: `is_byok` is unknown, so the metadata figure is taken as
  // the charge on its own.
  const fromMetadata = asNumber(asRecord(asRecord(asRecord(metadata)?.openrouter)?.usage)?.cost);
  return fromMetadata === undefined ? undefined : Math.round(fromMetadata * 1_000_000);
}

/** Which upstream provider OpenRouter routed to, when it says. */
export function routedProvider(metadata: unknown): string | undefined {
  const provider = asRecord(asRecord(metadata)?.openrouter)?.provider;
  return typeof provider === "string" && provider !== "" ? provider : undefined;
}

/**
 * The provider's figure when there is one, our own when there is not.
 *
 * Shared by the loop, the compactor and the classifier, so all three decide the
 * source the same way.
 */
export function priceCall(
  usage: Usage,
  prices: ModelPrices | undefined,
  source: { providerUsage?: unknown; metadata?: unknown } = {},
): Usage {
  const fromProvider = providerCostMicros(source.providerUsage, source.metadata);
  if (fromProvider !== undefined) {
    const costSource: CostSource = "provider";
    return { ...usage, costMicros: fromProvider, costSource };
  }
  return { ...usage, ...costOf(usage, prices) };
}
