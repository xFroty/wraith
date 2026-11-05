import type { ModelCapabilities, ModelInfo, ModelListing } from "./capabilities";

/**
 * Model capabilities from models.dev. The catalog is a convenience, never a
 * gate: starting up must not touch the network, the cache keeps a projection
 * of the fields we use, and anything unknown answers "I don't know" and the
 * provider decides.
 *
 * The cache is a port, not a file: the core owns no disk, and the CLI passes
 * an implementation backed by its data directory.
 */

export const MODELS_DEV_ENDPOINT = "https://models.dev/api.json";

/** One day. The catalog changes weekly; nobody needs it fresher than this. */
export const DEFAULT_TTL_MS = 24 * 60 * 60 * 1_000;

/**
 * Bumped whenever `toModelInfo` learns a new field. The cache holds our
 * projection, so an old cache lacks the new field, and an ETag keeps it that
 * way: a 304 keeps the old index. Exported so host fixtures follow the bump.
 */
export const CAPABILITY_CACHE_VERSION = 3;

/**
 * The models the Codex backend on a ChatGPT subscription serves. The `openai`
 * table lists everything the API does, and the backend refuses most of it. The
 * catalog cannot tell the two apart, so this set is kept by hand.
 */
export const CODEX_MODELS: ReadonlySet<string> = new Set([
  "gpt-6.1-sol",
  "gpt-6-astra",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-5.6-sol",
  "gpt-5.6-luna",
  "gpt-5.6-terra",
  "gpt-5.5",
  "gpt-5.4",
  "gpt-5.4-mini",
  "gpt-5.3-codex-spark",
]);

/**
 * The input window that backend gives on a ChatGPT login. The `openai` table
 * lists the API's, several times larger, so these are kept by hand too.
 */
const CODEX_WINDOW = 272_000;
const CODEX_WINDOWS: Readonly<Record<string, number>> = {
  "gpt-6.1-sol": 500_000,
  "gpt-5.3-codex-spark": 128_000,
};

/** Which catalog table a provider reads, and which of its rows it may offer. */
export interface CatalogView {
  key: string;
  only?: ReadonlySet<string>;
  /** This backend's own window for a model, where the table's is not it. */
  contextLimit?: (modelId: string) => number;
}

const VIEWS_BY_TYPE: Readonly<Record<string, CatalogView>> = {
  openrouter: { key: "openrouter" },
  "openai-codex": {
    key: "openai",
    only: CODEX_MODELS,
    contextLimit: (modelId) => CODEX_WINDOWS[modelId] ?? CODEX_WINDOW,
  },
};

function seenThrough(view: CatalogView, modelId: string, info: ModelInfo): ModelInfo {
  return view.contextLimit === undefined ? info : { ...info, contextLimit: view.contextLimit(modelId) };
}

/**
 * The table follows the provider's **type**, not its name: `codex` is what a
 * config calls it and `openai` is what models.dev does. Any other type keeps
 * the name, which is what a gateway called `groq` or `deepinfra` needs.
 */
export function catalogView(providerName: string, type?: string): CatalogView {
  return (type === undefined ? undefined : VIEWS_BY_TYPE[type]) ?? { key: providerName };
}

/** Where a host keeps the catalog between runs: a file, a key in Redis, a variable. */
export interface CapabilityStorage {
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
  /**
   * The tables this index was cut for, sorted; absent means all of them. A 304
   * says the catalog is unchanged, not the cut: it keeps an old cut for good.
   */
  providers?: string[];
}

export type RefreshOutcome = "updated" | "unchanged" | "unavailable";

export interface ModelsDevOptions {
  /** Absent: the catalog lives in memory only, and `load()` has nothing to read. */
  storage?: CapabilityStorage;
  fetchImpl?: typeof globalThis.fetch;
  endpoint?: string;
  /**
   * Keep only these providers' tables; everything still lands in `byModel`.
   * Names alone read the table of that name. With types — a config's
   * `providers` fits as it is — a provider reads the table its type maps to.
   */
  providers?: readonly string[] | Readonly<Record<string, { readonly type: string }>>;
  ttlMs?: number;
  now?: () => number;
  /**
   * A catalog baked in at build time, or one the host fetched itself. In use
   * from the start; what `load()` finds in storage replaces it. The core
   * neither fetches it nor knows where it came from.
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

/**
 * Reads `reasoning_options: [{ type: "effort", values: [...] }]`. A JSON `null`
 * means reasoning off, which is `none`. `default` names no level and is left
 * out. A `toggle` option means thinking can be switched off: `none` too,
 * or the classifier's quickest first stage falls to the lowest listed level.
 */
function readEfforts(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const efforts: string[] = [];
  let toggle = false;
  for (const entry of value) {
    const option = asRecord(entry);
    if (option?.type === "toggle") toggle = true;
    if (option?.type !== "effort" || !Array.isArray(option.values)) continue;
    for (const level of option.values) {
      const name = level === null ? "none" : level;
      if (typeof name === "string" && name !== "default" && !efforts.includes(name)) efforts.push(name);
    }
  }
  if (toggle && efforts.length > 0 && !efforts.includes("none")) efforts.unshift("none");
  return efforts.length === 0 ? undefined : efforts;
}

const STATUSES: ReadonlySet<string> = new Set(["alpha", "beta", "deprecated"]);

function toModelInfo(raw: unknown): ModelInfo | null {
  const model = asRecord(raw);
  if (model === null) return null;

  const limit = asRecord(model.limit);
  const cost = asRecord(model.cost);
  const info: ModelInfo = {};

  if (typeof model.name === "string" && model.name !== "") info.name = model.name;
  if (typeof model.reasoning === "boolean") info.reasoning = model.reasoning;
  if (typeof model.release_date === "string" && model.release_date !== "") {
    info.releaseDate = model.release_date;
  }
  if (typeof model.status === "string" && STATUSES.has(model.status)) {
    info.status = model.status as NonNullable<ModelInfo["status"]>;
  }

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

  // Without these, a cached turn is priced with a multiplier even though the
  // catalog has the real rate.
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

      // Same model under several providers: keep the largest window, since a
      // too-small one compacts conversations that did not need it.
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
async function readStored(storage: CapabilityStorage | undefined): Promise<CachedIndex | null> {
  const text = (await storage?.read()) ?? null;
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
 * a flat list, without the provider tables. Fields are parsed by the shared
 * `toModelInfo`: a second copy would drift invisibly, because a snapshot only
 * runs when there is nothing to compare it against.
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
  options: ModelsDevOptions = {},
): ModelsDevCapabilities {
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const endpoint = options.endpoint ?? MODELS_DEV_ENDPOINT;

  // `fetchedAt` stays 0 under a snapshot: it is old by construction, and
  // pretending it is not would stop the first refresh that replaces it.
  let index: CapabilityIndex =
    options.snapshot === undefined
      ? emptyIndex()
      : { byProvider: options.snapshot.byProvider, byModel: options.snapshot.byModel };
  let fetchedAt = 0;
  let etag: string | undefined;

  const types: Readonly<Record<string, string>> = Array.isArray(options.providers)
    ? {}
    : Object.fromEntries(
        Object.entries((options.providers ?? {}) as Record<string, { type: string }>).map(
          ([name, provider]) => [name, provider.type],
        ),
      );
  const viewFor = (providerName: string): CatalogView =>
    catalogView(providerName, types[providerName]);

  const wanted: string[] | undefined =
    options.providers === undefined
      ? undefined
      : [
          ...new Set(
            (Array.isArray(options.providers)
              ? (options.providers as readonly string[])
              : Object.keys(options.providers)
            ).map((name) => viewFor(name).key),
          ),
        ].sort();

  const persist = async (): Promise<void> => {
    const cached: CachedIndex = {
      cacheVersion: CAPABILITY_CACHE_VERSION,
      fetchedAt,
      ...(etag === undefined ? {} : { etag }),
      ...(wanted === undefined ? {} : { providers: wanted }),
      byProvider: index.byProvider,
      byModel: index.byModel,
    };
    await options.storage?.write(JSON.stringify(cached));
  };

  return {
    get index() {
      return index;
    },

    lookup(providerName: string, modelId: string): ModelInfo | null {
      const view = viewFor(providerName);
      const info = index.byProvider[view.key]?.[modelId] ?? index.byModel[modelId];
      return info === undefined ? null : seenThrough(view, modelId, info);
    },

    list(providerName: string): readonly ModelListing[] {
      const view = viewFor(providerName);
      return Object.entries(index.byProvider[view.key] ?? {})
        .filter(([id]) => view.only === undefined || view.only.has(id))
        .map(([id, info]) => ({ id, info: seenThrough(view, id, info) }));
    },

    isStale(): boolean {
      return now() - fetchedAt > ttlMs;
    },

    async load(): Promise<void> {
      // Every miss (no storage, no file, a damaged one, an old format) keeps
      // what is already in memory: the snapshot, or nothing.
      const cached = await readStored(options.storage);
      if (cached === null) return;

      index = { byProvider: cached.byProvider ?? {}, byModel: cached.byModel ?? {} };
      // Cut for other tables: still good for everything it has, but stale, and
      // fetched without the ETag — a 304 would keep the old cut for good.
      if (JSON.stringify(cached.providers) !== JSON.stringify(wanted)) return;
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

      // 304 comes back without a body.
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

      index = parseCapabilityIndex(payload, wanted);
      fetchedAt = now();
      etag = response.headers.get("etag") ?? undefined;
      await persist();
      return "updated";
    },
  };
}
