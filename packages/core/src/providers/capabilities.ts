/**
 * What a given model can actually be asked to do.
 *
 * Capability data may improve error messages but must never gate a call: the
 * default answers "I don't know" to everything, and the provider decides.
 *
 * `models-dev.ts` implements this interface against models.dev. Everything
 * above reads through it, so the source in use changes nothing for callers.
 */

export interface ModelInfo {
  /** What people call the model, when the catalog says. */
  name?: string;
  /**
   * Whether the catalog says it reasons. `false` is an answer, absent is not:
   * `/effort` tells the two apart and blocks neither.
   */
  reasoning?: boolean;
  /** "2026-07-14". Newest first is the order of an empty search. */
  releaseDate?: string;
  status?: "alpha" | "beta" | "deprecated";
  contextLimit?: number;
  outputLimit?: number;
  /** Effort levels this model accepts. Vocabularies differ per vendor. */
  reasoningEfforts?: string[];
  supportsTemperature?: boolean;
  supportsToolCall?: boolean;
  /**
   * What the model takes in, as models.dev names it: "text", "image", "pdf",
   * "audio", "video". Absent is "not known", never "text only".
   */
  input?: string[];
  inputPricePerMillion?: number;
  outputPricePerMillion?: number;
  /**
   * Cache rates, when the catalog publishes them. Missing ones are derived from
   * the input rate; a bill computed from them is always labelled an estimate.
   */
  cacheReadPricePerMillion?: number;
  cacheWritePricePerMillion?: number;
}

export interface ModelListing {
  id: string;
  info: ModelInfo;
}

/**
 * Keyed by catalog table, not by provider: which table a provider reads is
 * `catalogView`'s answer.
 */
export interface ModelCapabilities {
  lookup(table: string, modelId: string): ModelInfo | null;
  /**
   * What the catalog lists in a table, for a model picker. Never more than
   * `lookup` finds: each row must resolve through `lookup`. Empty means "no
   * list", never "no models"; a provider the catalog does not know still
   * takes any id typed by hand.
   */
  list(table: string): readonly ModelListing[];
}

/** Knows nothing, blocks nothing: the default source. */
export const permissiveCapabilities: ModelCapabilities = {
  lookup: () => null,
  list: () => [],
};

/** Builds a capability source from a plain table, for tests and for config. */
export function capabilitiesFromTable(
  table: Record<string, Record<string, ModelInfo>>,
): ModelCapabilities {
  return {
    lookup: (name, modelId) => table[name]?.[modelId] ?? null,
    list: (name) => Object.entries(table[name] ?? {}).map(([id, info]) => ({ id, info })),
  };
}
