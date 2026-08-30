/**
 * What a given model can actually be asked to do.
 *
 * This is a seam, not a subsystem. Today the default implementation answers
 * "I don't know" to everything and the provider decides — a model released
 * yesterday must stay usable, so capability data may improve error messages
 * but must never become a gate.
 *
 * `models-dev.ts` implements it against models.dev — compaction needs the
 * context window, the TUI model picker (M7) needs the effort vocabulary — and
 * everything above reads through this interface, so which source is in use
 * changes nothing for callers.
 */

export interface ModelInfo {
  contextLimit?: number;
  outputLimit?: number;
  /** Effort levels this model accepts. Vocabularies differ per vendor. */
  reasoningEfforts?: string[];
  supportsTemperature?: boolean;
  supportsToolCall?: boolean;
  inputPricePerMillion?: number;
  outputPricePerMillion?: number;
  /**
   * Cache rates, when the catalog publishes them. Missing ones are derived
   * from the input rate (§5.12 multipliers) — which is why a bill computed
   * from these is labelled an estimate whatever the catalog knew (§5.16.2).
   */
  cacheReadPricePerMillion?: number;
  cacheWritePricePerMillion?: number;
}

export interface ModelCapabilities {
  lookup(providerName: string, modelId: string): ModelInfo | null;
}

/** Knows nothing, blocks nothing. The default until M4 needs more. */
export const permissiveCapabilities: ModelCapabilities = {
  lookup: () => null,
};

/** Builds a capability source from a plain table, for tests and for config. */
export function capabilitiesFromTable(
  table: Record<string, Record<string, ModelInfo>>,
): ModelCapabilities {
  return {
    lookup: (providerName, modelId) => table[providerName]?.[modelId] ?? null,
  };
}
