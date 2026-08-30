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

/**
 * Bumped whenever `toModelInfo` learns a new field.
 *
 * What is cached is our *projection*, not the payload, so widening it leaves
 * every existing cache answering without the new fields — and an ETag makes
 * that permanent, because a 304 keeps the old index and refreshes only its
 * timestamp. Found by looking: after cache prices were added, a year-old cache
 * would have gone on pricing cached tokens by multiplier for ever, with nothing
 * anywhere reporting it.
 *
 * 2: cache read and write prices (M6.5).
 *
 * Exported so a host writing a cache fixture follows the bump instead of
 * pinning a number that quietly stops meaning "current".
 */
export const CAPABILITY_CACHE_VERSION = 2;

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
  /**
   * A catalog baked in at build time, used only when the cache has nothing
   * (§M6). Third level, under the file cache and over the network — which is
   * the entire difference between a floor and the "snapshot as a source" that
   * M1.5 warns against. Whoever has the data supplies it; the core neither
   * fetches nor knows where it came from.
   */
  snapshot?: CapabilityIndex;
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

  // Kept from M6.5 on: without them a cached turn is priced with a multiplier
  // when the catalog knew the real rate all along (§5.16.2).
  const cacheRead = asNumber(cost?.cache_read);
  if (cacheRead !== undefined) info.cacheReadPricePerMillion = cacheRead;

  const cacheWrite = asNumber(cost?.cache_write);
  if (cacheWrite !== undefined) info.cacheWritePricePerMillion = cacheWrite;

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

/** Null for every kind of miss: absent, unparsable, or written by an old build. */
async function readCache(cache: CapabilityCache): Promise<CachedIndex | null> {
  const text = await cache.read();
  if (text === null) return null;

  try {
    const cached = JSON.parse(text) as CachedIndex;
    return cached.cacheVersion === CAPABILITY_CACHE_VERSION ? cached : null;
  } catch {
    // A damaged cache is a cache miss, never a failed start.
    return null;
  }
}

/**
 * The other shape models.dev publishes: one entry per model, keyed by id or in
 * a flat list, without the provider tables.
 *
 * It exists so a build can bake in 289 KB instead of 4.3 MB — and the instinct
 * here is to write a second function computing the same fields, which is
 * precisely the illness `readUsage` had in M4.5. Worse: a drift between the two
 * would be **invisible**, because a snapshot only ever runs when there is
 * nothing to compare it against. So this is a thin wrapper over the shape, and
 * `toModelInfo` — the part that decides what a model *is* — is shared.
 */
export function parseModelIndex(payload: unknown): CapabilityIndex {
  const byModel: Record<string, ModelInfo> = {};

  const entries: [string, unknown][] = Array.isArray(payload)
    ? payload.map((model) => [String(asRecord(model)?.id ?? ""), model])
    : Object.entries(asRecord(payload) ?? {});

  for (const [key, raw] of entries) {
    const model = asRecord(raw);
    const id = typeof model?.id === "string" && model.id !== "" ? model.id : key;
    if (id === "") continue;

    const info = toModelInfo(raw);
    if (info === null) continue;

    // Same rule as the provider-keyed shape: the roomiest window wins, because
    // a window that is too small compacts conversations that did not need it.
    const known = byModel[id];
    if (known === undefined || (info.contextLimit ?? 0) > (known.contextLimit ?? 0)) {
      byModel[id] = info;
    }
  }

  return { byProvider: {}, byModel };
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
      cacheVersion: CAPABILITY_CACHE_VERSION,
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
      const cached = await readCache(options.cache);
      if (cached === null) {
        // Every miss lands here — no file, a damaged one, an old format —
        // because from a caller's side they are the same event, and the floor
        // exists for exactly that event. `fetchedAt` stays 0 on purpose: a
        // snapshot is old by construction, and pretending otherwise would stop
        // the first refresh that replaces it.
        if (options.snapshot !== undefined) {
          index = { byProvider: options.snapshot.byProvider, byModel: options.snapshot.byModel };
        }
        return;
      }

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
