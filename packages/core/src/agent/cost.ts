import type { CostSource, Usage } from "../events/types";
import type { ModelInfo } from "../providers/capabilities";

/**
 * What a call cost, in micro-dollars (§5.16).
 *
 * Two sources, and the label saying which one answered: the provider's own
 * figure when it sends one, our own arithmetic when it does not. A total mixing
 * the two is reported as an estimate, because that is what it is — Cline showed
 * $3.30 against a real OpenRouter bill of $7.87 by doing only the arithmetic and
 * calling the result a cost (cline#1752).
 *
 * Everything here is integer micro-dollars. Prices are quoted per million
 * tokens, so `tokens × pricePerMillion` already *is* micro-dollars — there is no
 * division anywhere in this file, and one `Math.round` at the very end.
 */

/** USD per million tokens: the unit models.dev publishes and config copies. */
export interface ModelPrices {
  input: number;
  output: number;
  /** Absent means "derive it from `input`" — the result is still an estimate. */
  cacheRead?: number;
  cacheWrite?: number;
}

/** Vendor-independent ratios from §5.12, used only when a rate is missing. */
export const CACHE_READ_MULTIPLIER = 0.1;
export const CACHE_WRITE_MULTIPLIER = 1.25;

/**
 * The part of the input billed at the full rate.
 *
 * `noCacheTokens` when the provider reports it, and otherwise derived by
 * subtraction — never `inputTokens` on its own, which counts cache reads at ten
 * times their price and made a cached turn read seven times too expensive in the
 * M4.5 numbers (§5.16.1).
 *
 * The subtraction is not the same mistake in disguise: it is the identity the
 * SDK documents and our own measurement confirmed (6071 = 5852 + 216 + 3).
 * Without it a provider that reports cache counters but no `noCacheTokens`
 * would be billed for its output alone.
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
 * The cost fields for one call, or nothing at all.
 *
 * Nothing at all is the point: without a price there is no `costMicros`, and a
 * front end prints `—`. Zero would be true for a local Ollama and a lie for a
 * company gateway, and only whoever wrote the price knows which one this is
 * (opencode#17223, closed "not planned" — §5.16.4).
 */
export function costOf(usage: Usage, prices: ModelPrices | undefined): Usage {
  if (prices === undefined) return {};
  return { costMicros: estimateCost(usage, prices), costSource: "estimate" };
}

/**
 * Prices for a model: what its owner wrote, then what the catalog knows.
 *
 * The configured price wins. It is a statement about the bill this user
 * actually receives — a private deployment, a gateway with a markup, a
 * negotiated rate — while the catalog is a public list price for a model of the
 * same name. Deferring to the catalog here would repeat opencode#17223 in a
 * subtler form: the number would exist in the config file and never be used.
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
 * **`upstream_inference_cost` is only additional spending under BYOK, and
 * `is_byok` is the only thing that says which case this is.** On an ordinary
 * account OpenRouter reports it *equal to* `cost` — the same money described
 * twice, once as what you were charged and once as what the upstream charged
 * them — so adding the two doubles every bill. Measured, not reasoned about:
 * a live call came back `is_byok: false`, `cost: 7.78e-6`,
 * `upstream_inference_cost: 7.78e-6`, and our run reported exactly 2.00× the
 * provider's list price (§5.16.2).
 *
 * The flag does not change what the two numbers are; it changes whether one is
 * *inside* the other. On an ordinary account `upstream` is a breakdown line —
 * the "of which, inference" on the invoice — so the total is `cost` and the
 * remainder is OpenRouter's margin (zero in the measurement: they bill the
 * upstream's rate and earn on credit top-ups). Under BYOK the two are disjoint,
 * charged to different wallets: `cost` is the routing fee on the OpenRouter
 * account and `upstream` is what the user's own key was charged at the vendor,
 * so only their sum is the real spend. Subtraction is meaningless there, which
 * is the tell that these are two arrangements and not one formula.
 *
 * That BYOK branch is **not verified** — it follows the vendor's documentation,
 * and the tests below prove only that we sum when the flag is set. Said out
 * loud because the bug this comment exists for came from an unverified premise
 * about this very field.
 *
 * Read from the vendor's own `usage` block (`LanguageModelUsage.raw`), because
 * that is where `is_byok` is: the SDK's normalised `providerMetadata` copy
 * drops it, and without it there is no honest way to decide whether to add.
 * That copy stays a fallback and never adds — for a non-BYOK account, which is
 * almost everyone, `cost` alone is exactly right.
 *
 * A dollar amount arrives as a float; this is the one place a division by
 * nothing turns into a multiplication by a million, and it rounds once.
 */
export function providerCostMicros(providerUsage: unknown, metadata?: unknown): number | undefined {
  const raw = asRecord(providerUsage);
  const cost = asNumber(raw?.cost);

  if (raw !== null && cost !== undefined) {
    const upstream = asNumber(asRecord(raw.cost_details)?.upstream_inference_cost) ?? 0;
    return Math.round((cost + (raw.is_byok === true ? upstream : 0)) * 1_000_000);
  }

  // No raw block: the normalised metadata still carries a figure, and without
  // `is_byok` the only defensible reading of it is the charge on its own.
  const fromMetadata = asNumber(asRecord(asRecord(asRecord(metadata)?.openrouter)?.usage)?.cost);
  return fromMetadata === undefined ? undefined : Math.round(fromMetadata * 1_000_000);
}

/** Which upstream provider OpenRouter actually routed to, when it says (§5.16.7). */
export function routedProvider(metadata: unknown): string | undefined {
  const provider = asRecord(asRecord(metadata)?.openrouter)?.provider;
  return typeof provider === "string" && provider !== "" ? provider : undefined;
}

/**
 * The provider's figure when there is one, our own when there is not.
 *
 * One function, so that "who priced this call" is decided identically for the
 * loop, the compactor and the classifier. Three copies of this decision would
 * differ first in the auxiliary models, where nobody is looking.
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
