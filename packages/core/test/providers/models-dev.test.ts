import { describe, expect, test } from "bun:test";
import { catalogTables, catalogView, listInView, lookupInView } from "../../src/providers/catalog-view";
import type { CapabilityStorage } from "../../src/providers/models-dev";
import {
  createModelsDevCapabilities,
  parseCapabilityIndex,
  parseModelIndex,
} from "../../src/providers/models-dev";

/**
 * L1 — the capability catalog. No test here touches the network: the fetch is
 * injected exactly like the one in the provider registry.
 */

const payload = {
  openrouter: {
    id: "openrouter",
    models: {
      "vendor/big": {
        id: "vendor/big",
        limit: { context: 200_000, output: 64_000 },
        cost: { input: 3, output: 15 },
        reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
        tool_call: true,
        temperature: true,
        modalities: { input: ["text", "image", "pdf"], output: ["text"] },
      },
      "vendor/plain": { id: "vendor/plain", limit: { context: 8_000 } },
    },
  },
  other: {
    id: "other",
    models: { "vendor/big": { id: "vendor/big", limit: { context: 32_000 } } },
  },
  broken: { id: "broken" },
};

function memoryStorage(initial: string | null = null): CapabilityStorage & { text: string | null } {
  const stored = {
    text: initial,
    async read() {
      return stored.text;
    },
    async write(text: string) {
      stored.text = text;
    },
  };
  return stored;
}

type FakeFetch = (url: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Bun's `fetch` type carries extras a stub has no business implementing. */
const asFetch = (fake: FakeFetch): typeof globalThis.fetch =>
  fake as unknown as typeof globalThis.fetch;

function respond(body: unknown, init: { status?: number; etag?: string } = {}): Response {
  const headers = new Headers(init.etag === undefined ? {} : { etag: init.etag });
  return new Response(init.status === 304 ? null : JSON.stringify(body), {
    status: init.status ?? 200,
    headers,
  });
}

describe("parseCapabilityIndex", () => {
  test("keeps the fields we act on and drops the rest", () => {
    const index = parseCapabilityIndex(payload);
    expect(index.byProvider.openrouter?.["vendor/big"]).toEqual({
      contextLimit: 200_000,
      outputLimit: 64_000,
      reasoningEfforts: ["low", "high", "max"],
      supportsTemperature: true,
      supportsToolCall: true,
      input: ["text", "image", "pdf"],
      inputPricePerMillion: 3,
      outputPricePerMillion: 15,
    });
  });

  test("a model that names no input kinds is not known, not text only", () => {
    expect(parseCapabilityIndex(payload).byProvider.openrouter?.["vendor/plain"]?.input).toBeUndefined();
  });

  test("keeps the roomiest window in the model-only index", () => {
    expect(parseCapabilityIndex(payload).byModel["vendor/big"]?.contextLimit).toBe(200_000);
  });

  test("keeps the cache rates, so a cached turn is not priced by multiplier", () => {
    const priced = parseCapabilityIndex({
      openrouter: {
        models: {
          "vendor/cached": {
            id: "vendor/cached",
            cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 },
          },
        },
      },
    });

    expect(priced.byProvider.openrouter?.["vendor/cached"]).toMatchObject({
      cacheReadPricePerMillion: 0.3,
      cacheWritePricePerMillion: 3.75,
    });
  });

  test("keeps only the requested providers, but every model in the flat index", () => {
    const index = parseCapabilityIndex(payload, ["openrouter"]);
    expect(Object.keys(index.byProvider)).toEqual(["openrouter"]);
    expect(index.byModel["vendor/big"]).toBeDefined();
  });

  test("survives a payload shaped like nothing we expected", () => {
    expect(parseCapabilityIndex(null)).toEqual({ byProvider: {}, byModel: {} });
    expect(parseCapabilityIndex({ x: 1 }).byProvider).toEqual({});
  });
});

/**
 * The build fetches the by-model file and the runtime fetches the by-provider
 * one, so two shapes describe the same models — and the instinct is to write a
 * second projection. That drift would be **invisible**: a snapshot only ever
 * applies when there is nothing to compare it against, and the symptom would be
 * compaction firing early, not an error. Hence one shared `toModelInfo` and
 * this test, which is the only thing standing between the two.
 */
describe("parseModelIndex — the other shape, the same projection", () => {
  const flat = {
    "vendor/big": {
      id: "vendor/big",
      limit: { context: 200_000, output: 64_000 },
      cost: { input: 3, output: 15 },
      reasoning_options: [{ type: "effort", values: ["low", "high", "max"] }],
      tool_call: true,
      temperature: true,
      modalities: { input: ["text", "image", "pdf"], output: ["text"] },
    },
    "vendor/plain": { id: "vendor/plain", limit: { context: 8_000 } },
  };

  test("agrees model for model with the provider-keyed shape", () => {
    const fromProviders = parseCapabilityIndex(payload).byModel;
    const fromModels = parseModelIndex(flat).byModel;

    expect(fromModels["vendor/big"]).toEqual(fromProviders["vendor/big"] as never);
    expect(fromModels["vendor/plain"]).toEqual(fromProviders["vendor/plain"] as never);
  });

  test("reads a list as readily as a map, since the endpoint may serve either", () => {
    expect(parseModelIndex(Object.values(flat)).byModel).toEqual(parseModelIndex(flat).byModel);
  });

  test("keeps the roomiest window when a model appears twice", () => {
    const index = parseModelIndex([
      { id: "vendor/big", limit: { context: 32_000 } },
      { id: "vendor/big", limit: { context: 200_000 } },
    ]);
    expect(index.byModel["vendor/big"]?.contextLimit).toBe(200_000);
  });

  test("survives a payload shaped like nothing we expected", () => {
    expect(parseModelIndex(null).byModel).toEqual({});
    expect(parseModelIndex([{ limit: { context: 1 } }]).byModel).toEqual({});
  });
});

describe("createModelsDevCapabilities", () => {
  const capabilities = (storage: CapabilityStorage, fetchImpl?: FakeFetch, now = () => 1_000) =>
    createModelsDevCapabilities({
      storage,
      ...(fetchImpl === undefined ? {} : { fetchImpl: asFetch(fetchImpl) }),
      now,
      ttlMs: 100,
    });

  test("starting up reads the cache and nothing else", async () => {
    const storage = memoryStorage();
    const models = capabilities(storage, () => {
      throw new Error("the network must not be touched on load");
    });

    await models.load();
    expect(models.lookup("openrouter", "vendor/big")).toBeNull();
  });

  test("falls back to the model id when the provider is unknown to models.dev", async () => {
    const storage = memoryStorage();
    const models = capabilities(storage, async () => respond(payload, { etag: '"v1"' }));
    await models.refresh();

    expect(models.lookup("my-local-gateway", "vendor/plain")?.contextLimit).toBe(8_000);
    expect(models.lookup("my-local-gateway", "nothing/here")).toBeNull();
  });

  test("a refresh writes a projection, not the payload", async () => {
    const storage = memoryStorage();
    const models = capabilities(storage, async () => respond(payload, { etag: '"v1"' }));

    expect(await models.refresh()).toBe("updated");
    expect(storage.text).toContain("contextLimit");
    expect(storage.text).not.toContain("release_date");
  });

  test("a second refresh sends the ETag and accepts a 304 without a body", async () => {
    const storage = memoryStorage();
    const seen: (string | null)[] = [];
    const models = capabilities(storage, async (_url, init) => {
      const headers = new Headers(init?.headers);
      seen.push(headers.get("if-none-match"));
      return seen.length === 1
        ? respond(payload, { etag: '"v1"' })
        : respond(null, { status: 304 });
    });

    await models.refresh();
    expect(await models.refresh()).toBe("unchanged");
    expect(seen).toEqual([null, '"v1"']);
    expect(models.lookup("openrouter", "vendor/big")?.contextLimit).toBe(200_000);
  });

  test("a session started later reuses what the cache holds", async () => {
    const storage = memoryStorage();
    await capabilities(storage, async () => respond(payload, { etag: '"v1"' })).refresh();

    const restarted = capabilities(storage);
    await restarted.load();
    expect(restarted.lookup("openrouter", "vendor/big")?.contextLimit).toBe(200_000);
  });

  test("an unreachable endpoint degrades instead of failing", async () => {
    const storage = memoryStorage();
    const models = capabilities(storage, async () => {
      throw new Error("ENOTFOUND");
    });

    expect(await models.refresh()).toBe("unavailable");
    expect(models.lookup("openrouter", "vendor/big")).toBeNull();
  });

  test("a server error leaves the previous answer standing", async () => {
    const storage = memoryStorage();
    let fail = false;
    const models = capabilities(storage, async () =>
      fail ? respond({}, { status: 500 }) : respond(payload, { etag: '"v1"' }),
    );

    await models.refresh();
    fail = true;
    expect(await models.refresh()).toBe("unavailable");
    expect(models.lookup("openrouter", "vendor/big")?.contextLimit).toBe(200_000);
  });

  test("a damaged cache is a miss, not a crash", async () => {
    const storage = memoryStorage("{ not json");
    const models = capabilities(storage);

    await models.load();
    expect(models.lookup("openrouter", "vendor/big")).toBeNull();
  });

  /**
   * What is stored is our projection, so a cache written before a field existed
   * answers without it — and an ETag would make that permanent, since a 304
   * keeps the old index and refreshes only its timestamp. Bumping the version
   * is what turns "silently missing a field for ever" into an ordinary miss.
   */
  test("a cache written by an older projection is a miss", async () => {
    const stale = JSON.stringify({
      cacheVersion: 1,
      fetchedAt: 900,
      etag: '"v1"',
      byProvider: { openrouter: { "vendor/big": { contextLimit: 200_000 } } },
      byModel: {},
    });

    const models = capabilities(memoryStorage(stale));
    await models.load();
    expect(models.lookup("openrouter", "vendor/big")).toBeNull();
  });

  /**
   * The snapshot is a floor, and the whole difference between a floor and the
   * "snapshot as a source" that is ruled out is the order of the levels. So
   * the order is what is asserted, in both directions.
   */
  describe("the baked-in snapshot", () => {
    const snapshot = parseModelIndex({ "vendor/big": { limit: { context: 111_000 } } });

    test("is in use from the start, before load()", () => {
      const models = createModelsDevCapabilities({ snapshot });
      expect(models.lookup("openrouter", "vendor/big")?.contextLimit).toBe(111_000);
    });

    test("fills in when the cache has nothing", async () => {
      const models = createModelsDevCapabilities({ storage: memoryStorage(), snapshot });

      await models.load();
      expect(models.lookup("openrouter", "vendor/big")?.contextLimit).toBe(111_000);
    });

    test("does not override a cache that does have something", async () => {
      const storage = memoryStorage();
      await createModelsDevCapabilities({
        storage,
        fetchImpl: asFetch(async () => respond(payload)),
      }).refresh();

      const models = createModelsDevCapabilities({ storage, snapshot });
      await models.load();
      expect(models.lookup("openrouter", "vendor/big")?.contextLimit).toBe(200_000);
    });

    test("a damaged cache falls to the snapshot rather than to nothing", async () => {
      const models = createModelsDevCapabilities({ storage: memoryStorage("{ not json"), snapshot });

      await models.load();
      expect(models.lookup("openrouter", "vendor/big")?.contextLimit).toBe(111_000);
    });

    /**
     * A snapshot is old by construction. Claiming otherwise would suppress the
     * first refresh, which is the only thing that ever replaces it.
     */
    test("counts as stale, so the first refresh still happens", async () => {
      const models = createModelsDevCapabilities({
        storage: memoryStorage(),
        snapshot,
        now: () => 10_000,
        ttlMs: 100,
      });

      await models.load();
      expect(models.isStale()).toBe(true);
    });
  });

  /**
   * The table follows the provider's type — models.dev calls Codex's
   * catalog `openai` — and a cache remembers which tables it was cut for,
   * because a 304 says the catalog is unchanged, not that our filter is.
   */
  describe("the picker's view", () => {
    const catalog = {
      openrouter: payload.openrouter,
      openai: {
        id: "openai",
        models: {
          "gpt-6-sol": {
            id: "gpt-6-sol",
            name: "GPT-6 Sol",
            limit: { context: 272_000 },
            reasoning: true,
            release_date: "2026-07-01",
            reasoning_options: [{ type: "effort", values: [null, "low", "high", "default"] }],
          },
          "gpt-6-sol-api-only": { id: "gpt-6-sol-api-only", limit: { context: 272_000 } },
          "gpt-4-old": { id: "gpt-4-old", limit: { context: 8_000 }, status: "deprecated" },
        },
      },
      // The same id elsewhere with a roomier window: `byModel` keeps this one,
      // so only the right table gives Codex its own 272k.
      azure: { id: "azure", models: { "gpt-6-sol": { id: "gpt-6-sol", limit: { context: 1_000_000 } } } },
    };

    const typed = {
      openrouter: { type: "openrouter" },
      codex: { type: "openai-codex" },
    };

    /** DeepSeek V4 Flash on OpenRouter: levels `high` and `xhigh`, and a toggle. */
    test("a toggle means thinking can be switched off, which is none", () => {
      const info = parseCapabilityIndex({
        openrouter: {
          models: {
            flash: {
              id: "flash",
              reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["high", "xhigh"] }],
            },
          },
        },
      }).byProvider.openrouter?.["flash"];
      expect(info?.reasoningEfforts).toEqual(["none", "high", "xhigh"]);
    });

    test("the projection carries what a picker shows", () => {
      const info = parseCapabilityIndex(catalog).byProvider.openai?.["gpt-6-sol"];
      expect(info).toMatchObject({ name: "GPT-6 Sol", reasoning: true, releaseDate: "2026-07-01" });
      // null is "reasoning off", which the portable enum calls none; default names no level.
      expect(info?.reasoningEfforts).toEqual(["none", "low", "high"]);
      expect(parseCapabilityIndex(catalog).byProvider.openai?.["gpt-4-old"]?.status).toBe("deprecated");
    });

    const codex = catalogView("codex", "openai-codex");

    test("a config's providers name their tables by type, sorted, without repeats", () => {
      expect(
        catalogTables({ ...typed, groq: { type: "openai-compatible" }, also: { type: "openrouter" } }),
      ).toEqual(["groq", "openai", "openrouter"]);
    });

    test("codex reads the openai table, and lists only what its backend serves", async () => {
      const models = createModelsDevCapabilities({
        storage: memoryStorage(),
        tables: catalogTables(typed),
        fetchImpl: asFetch(async () => respond(catalog)),
      });
      await models.refresh();

      expect(lookupInView(models, codex, "gpt-6-sol")?.contextLimit).toBe(272_000);
      expect(listInView(models, codex).map((listing) => listing.id)).toEqual(["gpt-6-sol"]);
      expect(models.list("openrouter").map((listing) => listing.id)).toEqual([
        "vendor/big",
        "vendor/plain",
      ]);
    });

    // The table lists the API's window; a ChatGPT login is given far less.
    test("codex gets its backend's window, not the API's from the table", async () => {
      const api = {
        openai: {
          id: "openai",
          models: {
            "gpt-6-luna": { id: "gpt-6-luna", limit: { context: 1_050_000 } },
            "gpt-6.1-sol": { id: "gpt-6.1-sol", limit: { context: 1_050_000 } },
          },
        },
      };
      const models = createModelsDevCapabilities({
        storage: memoryStorage(),
        tables: ["openai"],
        fetchImpl: asFetch(async () => respond(api)),
      });
      await models.refresh();

      expect(lookupInView(models, codex, "gpt-6-luna")?.contextLimit).toBe(272_000);
      expect(lookupInView(models, codex, "gpt-6.1-sol")?.contextLimit).toBe(500_000);
      expect(listInView(models, codex).map((listing) => listing.info.contextLimit)).toEqual([
        272_000, 500_000,
      ]);
      // The same rows reached with an API key keep the table's number.
      expect(models.lookup("openai", "gpt-6-luna")?.contextLimit).toBe(1_050_000);
    });

    test("a provider the catalog does not know has no list, and lookup still falls back", async () => {
      const providers = { ...typed, ollama: { type: "openai-compatible" } };
      const models = createModelsDevCapabilities({
        storage: memoryStorage(),
        tables: catalogTables(providers),
        fetchImpl: asFetch(async () => respond(catalog)),
      });
      await models.refresh();

      const ollama = catalogView("ollama", "openai-compatible");
      expect(listInView(models, ollama)).toEqual([]);
      expect(lookupInView(models, ollama, "vendor/plain")?.contextLimit).toBe(8_000);
    });

    test("never lists a row lookup cannot find", async () => {
      const models = createModelsDevCapabilities({
        storage: memoryStorage(),
        tables: catalogTables(typed),
        fetchImpl: asFetch(async () => respond(catalog)),
      });
      await models.refresh();

      for (const view of [catalogView("openrouter", "openrouter"), codex]) {
        for (const { id, info } of listInView(models, view)) {
          expect(lookupInView(models, view, id)).toEqual(info);
        }
      }
    });

    test("a provider added since the cache was written is fetched again, without the ETag", async () => {
      const storage = memoryStorage();
      await createModelsDevCapabilities({
        storage,
        tables: catalogTables({ openrouter: { type: "openrouter" } }),
        fetchImpl: asFetch(async () => respond(catalog, { etag: '"v1"' })),
      }).refresh();

      const sent: (string | null)[] = [];
      const widened = createModelsDevCapabilities({
        storage,
        tables: catalogTables(typed),
        now: () => 10_000_000,
        ttlMs: 60_000,
        fetchImpl: asFetch(async (_url, init) => {
          const tag = new Headers(init?.headers).get("if-none-match");
          sent.push(tag);
          return tag === null ? respond(catalog, { etag: '"v1"' }) : respond(null, { status: 304 });
        }),
      });
      await widened.load();

      expect(widened.isStale()).toBe(true);
      await widened.refresh();
      expect(sent).toEqual([null]);
      expect(listInView(widened, codex).map((listing) => listing.id)).toEqual(["gpt-6-sol"]);
    });

    test("a table is read by its own name", async () => {
      const models = createModelsDevCapabilities({
        storage: memoryStorage(),
        tables: ["openai"],
        fetchImpl: asFetch(async () => respond(catalog)),
      });
      await models.refresh();

      expect(models.list("openai").map((listing) => listing.id)).toHaveLength(3);
    });
  });

  test("works without storage: load has nothing to read, refresh fills memory", async () => {
    const models = createModelsDevCapabilities({ fetchImpl: asFetch(async () => respond(payload)) });

    await models.load();
    expect(models.lookup("openrouter", "vendor/big")).toBeNull();
    expect(await models.refresh()).toBe("updated");
    expect(models.lookup("openrouter", "vendor/big")?.contextLimit).toBe(200_000);
  });

  test("knows when it is stale", async () => {
    let clock = 1_000;
    const storage = memoryStorage();
    const models = createModelsDevCapabilities({
      storage,
      fetchImpl: asFetch(async () => respond(payload, { etag: '"v1"' })),
      now: () => clock,
      ttlMs: 100,
    });

    expect(models.isStale()).toBe(true);
    await models.refresh();
    expect(models.isStale()).toBe(false);
    clock += 1_000;
    expect(models.isStale()).toBe(true);
  });
});
