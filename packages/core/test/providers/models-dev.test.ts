import { describe, expect, test } from "bun:test";
import type { CapabilityCache } from "../../src/providers/models-dev";
import {
  createModelsDevCapabilities,
  parseCapabilityIndex,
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

function memoryCache(initial: string | null = null): CapabilityCache & { text: string | null } {
  const cache = {
    text: initial,
    async read() {
      return cache.text;
    },
    async write(text: string) {
      cache.text = text;
    },
  };
  return cache;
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
      inputPricePerMillion: 3,
      outputPricePerMillion: 15,
    });
  });

  test("keeps the roomiest window in the model-only index", () => {
    expect(parseCapabilityIndex(payload).byModel["vendor/big"]?.contextLimit).toBe(200_000);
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

describe("createModelsDevCapabilities", () => {
  const capabilities = (cache: CapabilityCache, fetchImpl?: FakeFetch, now = () => 1_000) =>
    createModelsDevCapabilities({
      cache,
      ...(fetchImpl === undefined ? {} : { fetchImpl: asFetch(fetchImpl) }),
      now,
      ttlMs: 100,
    });

  test("starting up reads the cache and nothing else", async () => {
    const cache = memoryCache();
    const models = capabilities(cache, () => {
      throw new Error("the network must not be touched on load");
    });

    await models.load();
    expect(models.lookup("openrouter", "vendor/big")).toBeNull();
  });

  test("falls back to the model id when the provider is unknown to models.dev", async () => {
    const cache = memoryCache();
    const models = capabilities(cache, async () => respond(payload, { etag: '"v1"' }));
    await models.refresh();

    expect(models.lookup("my-local-gateway", "vendor/plain")?.contextLimit).toBe(8_000);
    expect(models.lookup("my-local-gateway", "nothing/here")).toBeNull();
  });

  test("a refresh writes a projection, not the payload", async () => {
    const cache = memoryCache();
    const models = capabilities(cache, async () => respond(payload, { etag: '"v1"' }));

    expect(await models.refresh()).toBe("updated");
    expect(cache.text).toContain("contextLimit");
    expect(cache.text).not.toContain("release_date");
  });

  test("a second refresh sends the ETag and accepts a 304 without a body", async () => {
    const cache = memoryCache();
    const seen: (string | null)[] = [];
    const models = capabilities(cache, async (_url, init) => {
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
    const cache = memoryCache();
    await capabilities(cache, async () => respond(payload, { etag: '"v1"' })).refresh();

    const restarted = capabilities(cache);
    await restarted.load();
    expect(restarted.lookup("openrouter", "vendor/big")?.contextLimit).toBe(200_000);
  });

  test("an unreachable endpoint degrades instead of failing", async () => {
    const cache = memoryCache();
    const models = capabilities(cache, async () => {
      throw new Error("ENOTFOUND");
    });

    expect(await models.refresh()).toBe("unavailable");
    expect(models.lookup("openrouter", "vendor/big")).toBeNull();
  });

  test("a server error leaves the previous answer standing", async () => {
    const cache = memoryCache();
    let fail = false;
    const models = capabilities(cache, async () =>
      fail ? respond({}, { status: 500 }) : respond(payload, { etag: '"v1"' }),
    );

    await models.refresh();
    fail = true;
    expect(await models.refresh()).toBe("unavailable");
    expect(models.lookup("openrouter", "vendor/big")?.contextLimit).toBe(200_000);
  });

  test("a damaged cache is a miss, not a crash", async () => {
    const cache = memoryCache("{ not json");
    const models = capabilities(cache);

    await models.load();
    expect(models.lookup("openrouter", "vendor/big")).toBeNull();
  });

  test("knows when it is stale", async () => {
    let clock = 1_000;
    const cache = memoryCache();
    const models = createModelsDevCapabilities({
      cache,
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
