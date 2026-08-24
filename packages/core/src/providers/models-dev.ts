import type { ModelCapabilities, ModelInfo } from "./capabilities";

/**
 * Model capabilities from models.dev (§5.9).
 *
 * Three rules shape this file, and all three come from the same place — a
 * catalog is a convenience, never a gate:
 *
 *   1. starting up must not touch the network,
 *   2. what we keep is a projection of the fields we use, not the 4.3 MB the
 *      endpoint serves,
 *   3. anything unknown answers "I don't know" and the provider decides.
 *
 * The cache is a port, not a file: the core does not own a disk (§5.10). The
 * CLI passes an implementation backed by its data directory.
 */

export const MODELS_DEV_ENDPOINT = "https://models.dev/api.json";

/** One day. The catalog changes weekly; nobody needs it fresher than this. */
export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1_000;

const CACHE_VERSION = 1;

export interface CapabilityCache {
  read(): Promise<string | null>;
  write(text: string): Promise<void>;
}

export interface CapabilityIndex {
  /** provider id → model id → what we use. */
  byProvider: Record<string, Record<string, ModelInfo>>;
  /**
   * Model id alone, for endpoints models.dev does not know as providers —
   * a local Ollama or a gateway named whatever its owner felt like.
   */
  byModel: Record<string, ModelInfo>;
}

interface CachedIndex extends CapabilityIndex {
  cacheVersion: number;
  fetchedAt: number;
  etag?: string;
}

export type RefreshOutcome = "updated" | "unchanged" | "unavailable";

export interface ModelsDevOptions {
  cache: CapabilityCache;
  fetchImpl?: typeof globalThis.fetch;
  endpoint?: string;
  /** Keep only these providers' tables. Everything still lands in `byModel`. */
  providers?: readonly string[];
  ttlMs?: number;
  now?: () => number;
}

export interface ModelsDevCapabilities extends ModelCapabilities {
  /** Reads the cache. Never goes near the network. */
  load(): Promise<void>;
  /** Conditional request; returns what happened instead of throwing. */
  refresh(): Promise<RefreshOutcome>;
  isStale(): boolean;
  readonly index: CapabilityIndex;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** `reasoning_options: [{ type: "effort", values: [...] }]` — vendors differ. */
function readEfforts(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const efforts: string[] = [];
  for (const entry of value) {
    const option = asRecord(entry);
    if (option?.type !== "effort" || !Array.isArray(option.values)) continue;
    for (const level of option.values) if (typeof level === "string") efforts.push(level);
  }
  return efforts.length === 0 ? undefined : efforts;
}

function toModelInfo(raw: unknown): ModelInfo | null {
  const model = asRecord(raw);
  if (model === null) return null;

  const limit = asRecord(model.limit);
  const cost = asRecord(model.cost);
  const info: ModelInfo = {};

  const context = asNumber(limit?.context);
  if (context !== undefined) info.contextLimit = context;

  const output = asNumber(limit?.output);
  if (output !== undefined) info.outputLimit = output;

  const efforts = readEfforts(model.reasoning_options);
  if (efforts !== undefined) info.reasoningEfforts = efforts;

  if (typeof model.temperature === "boolean") info.supportsTemperature = model.temperature;
  if (typeof model.tool_call === "boolean") info.supportsToolCall = model.tool_call;

  const input = asNumber(cost?.input);
  if (input !== undefined) info.inputPricePerMillion = input;

  const outputPrice = asNumber(cost?.output);
  if (outputPrice !== undefined) info.outputPricePerMillion = outputPrice;

  return Object.keys(info).length === 0 ? null : info;
}

/**
 * The payload is keyed by provider, each holding its own `models` map. We keep
 * the handful of fields we act on; the rest — benchmarks, weights, release
 * dates — is somebody else's product.
 */
export function parseCapabilityIndex(
  payload: unknown,
  providers?: readonly string[],
): CapabilityIndex {
  const root = asRecord(payload);
  const wanted = providers === undefined ? null : new Set(providers);
  const byProvider: Record<string, Record<string, ModelInfo>> = {};
  const byModel: Record<string, ModelInfo> = {};

  for (const [providerName, rawProvider] of Object.entries(root ?? {})) {
    const models = asRecord(asRecord(rawProvider)?.models);
    if (models === null) continue;

    const table: Record<string, ModelInfo> = {};
    for (const [modelId, rawModel] of Object.entries(models)) {
      const info = toModelInfo(rawModel);
      if (info === null) continue;
      table[modelId] = info;

      // Same model served by several providers: keep the roomiest window,
      // because this fallback exists for endpoints we cannot identify and a
      // too-small window would compact conversations that did not need it.
      const known = byModel[modelId];
      if (known === undefined || (info.contextLimit ?? 0) > (known.contextLimit ?? 0)) {
        byModel[modelId] = info;
      }
    }

    if (wanted === null || wanted.has(providerName)) byProvider[providerName] = table;
  }

  return { byProvider, byModel };
}

function emptyIndex(): CapabilityIndex {
  return { byProvider: {}, byModel: {} };
}

export function createModelsDevCapabilities(
  options: ModelsDevOptions,
): ModelsDevCapabilities {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const endpoint = options.endpoint ?? MODELS_DEV_ENDPOINT;

  let index: CapabilityIndex = emptyIndex();
  let fetchedAt = 0;
  let etag: string | undefined;

  const persist = async (): Promise<void> => {
    const cached: CachedIndex = {
      cacheVersion: CACHE_VERSION,
      fetchedAt,
      ...(etag === undefined ? {} : { etag }),
      byProvider: index.byProvider,
      byModel: index.byModel,
    };
    await options.cache.write(JSON.stringify(cached));
  };

  return {
    get index() {
      return index;
    },

    lookup(providerName: string, modelId: string): ModelInfo | null {
      return index.byProvider[providerName]?.[modelId] ?? index.byModel[modelId] ?? null;
    },

    isStale(): boolean {
      return now() - fetchedAt > ttlMs;
    },

    async load(): Promise<void> {
      const text = await options.cache.read();
      if (text === null) return;

      let cached: CachedIndex;
      try {
        cached = JSON.parse(text) as CachedIndex;
      } catch {
        // A damaged cache is a cache miss, never a failed start.
        return;
      }
      if (cached.cacheVersion !== CACHE_VERSION) return;

      index = { byProvider: cached.byProvider ?? {}, byModel: cached.byModel ?? {} };
      fetchedAt = cached.fetchedAt ?? 0;
      etag = cached.etag;
    },

    async refresh(): Promise<RefreshOutcome> {
      const fetchImpl = options.fetchImpl ?? globalThis.fetch;

      let response: Response;
      try {
        response = await fetchImpl(endpoint, {
          headers: etag === undefined ? {} : { "if-none-match": etag },
        });
      } catch {
        // Offline, blocked, or behind a proxy that hates us: keep what we have.
        return "unavailable";
      }

      // 304 comes back without a body, which is the whole point of the ETag.
      if (response.status === 304) {
        fetchedAt = now();
        await persist();
        return "unchanged";
      }
      if (!response.ok) return "unavailable";

      let payload: unknown;
      try {
        payload = await response.json();
      } catch {
        return "unavailable";
      }

      index = parseCapabilityIndex(payload, options.providers);
      fetchedAt = now();
      etag = response.headers.get("etag") ?? undefined;
      await persist();
      return "updated";
    },
  };
}
