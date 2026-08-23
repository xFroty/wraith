/**
 * What a given model can actually be asked to do.
 *
 * This is a seam, not a subsystem. Today the default implementation answers
 * "I don't know" to everything and the provider decides — a model released
 * yesterday must stay usable, so capability data may improve error messages
 * but must never become a gate.
 *
 * The real implementation arrives with its first consumer: context-window
 * limits are needed by compaction (M4), and the effort vocabulary by the TUI
 * model picker (M7). Both read through this interface, so swapping the
 * permissive default for a models.dev-backed cache changes nothing above.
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
