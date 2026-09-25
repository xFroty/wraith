import { describe, expect, test } from "bun:test";
import type { ProviderConfig } from "../../src/config/schema";
import { isAgentError } from "../../src/errors";
import type { CacheOptions } from "../../src/providers/cache";
import { builtinProviderFactories } from "../../src/providers/factories/index";
import { openaiCacheCallOptions } from "../../src/providers/factories/openai-compatible";
import { openrouterCacheSettings } from "../../src/providers/factories/openrouter";
import type { ProviderFactory } from "../../src/providers/types";

/**
 * Building a provider and asking it for a model exercises the real vendor
 * packages without making a request — enough to catch wiring mistakes.
 * Loaders are awaited here, which is also the proof that lazy loading works.
 */

function providerConfig(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return { type: "openrouter", headers: {}, options: {}, ...overrides };
}

async function load(type: string): Promise<ProviderFactory> {
  const loader = builtinProviderFactories[type];
  if (loader === undefined) throw new Error(`no built-in factory for ${type}`);
  return loader();
}

describe("built-in registration", () => {
  test("ships openrouter, openai-compatible and openai-codex, and nothing is eagerly imported", () => {
    expect(Object.keys(builtinProviderFactories).sort()).toEqual([
      "openai-codex",
      "openai-compatible",
      "openrouter",
    ]);
    for (const loader of Object.values(builtinProviderFactories)) {
      expect(typeof loader).toBe("function");
    }
  });
});

describe("openrouter factory", () => {
  test("builds a model and exposes the catalogue endpoint", async () => {
    const factory = await load("openrouter");
    const provider = factory({
      name: "openrouter",
      apiKey: "sk-or-test",
      config: providerConfig(),
    });
    expect(provider.languageModel("vendor/model").modelId).toBe("vendor/model");
    expect(provider.modelsEndpoint).toBe("https://openrouter.ai/api/v1/models");
  });

  test("derives the catalogue endpoint from a custom baseURL", async () => {
    const factory = await load("openrouter");
    const provider = factory({
      name: "openrouter",
      apiKey: "sk-or-test",
      config: providerConfig({ baseURL: "https://proxy.internal/v1/" }),
    });
    expect(provider.modelsEndpoint).toBe("https://proxy.internal/v1/models");
  });

  test("exposes the catalogue without a key, so models stay discoverable", async () => {
    const factory = await load("openrouter");
    const provider = factory({ name: "openrouter", apiKey: "", config: providerConfig() });
    expect(provider.modelsEndpoint).toBe("https://openrouter.ai/api/v1/models");
  });

  test("demands the key when a model is built, and names the variable", async () => {
    const factory = await load("openrouter");
    const provider = factory({
      name: "openrouter",
      apiKey: "  ",
      config: providerConfig({ apiKeyEnv: "OPENROUTER_API_KEY" }),
    });
    try {
      provider.languageModel("vendor/model");
      throw new Error("expected languageModel to throw");
    } catch (error) {
      expect(isAgentError(error)).toBe(true);
      if (!isAgentError(error)) return;
      expect(error.code).toBe("config/missing-api-key");
      expect(error.details.envVar).toBe("OPENROUTER_API_KEY");
    }
  });
});

describe("openai-compatible factory", () => {
  test("builds a model against a local runtime without a key", async () => {
    const factory = await load("openai-compatible");
    const provider = factory({
      name: "ollama",
      apiKey: "",
      config: providerConfig({ type: "openai-compatible", baseURL: "http://localhost:11434/v1" }),
    });
    expect(provider.languageModel("llama3.2").modelId).toBe("llama3.2");
    expect(provider.modelsEndpoint).toBe("http://localhost:11434/v1/models");
  });

  test("requires a baseURL, since there is no default endpoint", async () => {
    const factory = await load("openai-compatible");
    try {
      factory({
        name: "ollama",
        apiKey: "",
        config: providerConfig({ type: "openai-compatible" }),
      });
      throw new Error("expected the factory to throw");
    } catch (error) {
      expect(isAgentError(error)).toBe(true);
      if (!isAgentError(error)) return;
      expect(error.code).toBe("config/invalid");
      expect(error.message).toContain("baseURL");
    }
  });
});

function cache(overrides: Partial<CacheOptions> = {}): CacheOptions {
  return { enabled: true, ttl: "1h", ...overrides };
}

describe("openrouter caching dialect", () => {
  test("usage accounting is unconditional, because zero is the only warning we get", () => {
    expect(openrouterCacheSettings().usage).toEqual({ include: true });
    expect(openrouterCacheSettings(cache({ enabled: false })).usage).toEqual({ include: true });
  });

  test("caching turns into a top-level cache_control with the chosen TTL", () => {
    expect(openrouterCacheSettings(cache()).cache_control).toEqual({
      type: "ephemeral",
      ttl: "1h",
    });
    expect(openrouterCacheSettings(cache({ ttl: "5m" })).cache_control?.ttl).toBe("5m");
  });

  test("a 24h intent lands on the longest TTL this vendor actually has", () => {
    expect(openrouterCacheSettings(cache({ ttl: "24h" })).cache_control?.ttl).toBe("1h");
  });

  test("the session key becomes the sticky-routing hint", () => {
    expect(openrouterCacheSettings(cache({ key: "session-1" })).extraBody).toEqual({
      session_id: "session-1",
    });
  });

  test("disabled caching sends neither the directive nor the key", () => {
    const settings = openrouterCacheSettings(cache({ enabled: false, key: "session-1" }));
    expect(settings.cache_control).toBeUndefined();
    expect(settings.extraBody).toBeUndefined();
  });
});

describe("openai-compatible caching dialect", () => {
  test("sends nothing until the endpoint is declared OpenAI-shaped", () => {
    // vLLM answers an unknown body field with a 400, and this factory also
    // serves Ollama and in-house gateways: silence is the only safe default.
    expect(openaiCacheCallOptions("local", cache({ key: "session-1" }))).toBeUndefined();
  });

  test("with the dialect, the routing key travels under the provider name", () => {
    expect(openaiCacheCallOptions("openai", cache({ dialect: "openai", key: "session-1" }))).toEqual(
      { openai: { prompt_cache_key: "session-1" } },
    );
  });

  test("retention is sent only for the one TTL this vendor understands", () => {
    expect(
      openaiCacheCallOptions("openai", cache({ dialect: "openai", key: "s", ttl: "24h" })),
    ).toEqual({ openai: { prompt_cache_key: "s", prompt_cache_retention: "24h" } });
    expect(
      openaiCacheCallOptions("openai", cache({ dialect: "openai", key: "s", ttl: "5m" })),
    ).toEqual({ openai: { prompt_cache_key: "s" } });
  });

  test("disabled caching sends nothing even with the dialect set", () => {
    expect(
      openaiCacheCallOptions("openai", cache({ enabled: false, dialect: "openai", key: "s" })),
    ).toBeUndefined();
  });

  test("no key and no retention to send means no options object at all", () => {
    expect(openaiCacheCallOptions("openai", cache({ dialect: "openai" }))).toBeUndefined();
  });

  test("the factory reports what it can do and hands its dialect to the registry", async () => {
    const factory = await load("openai-compatible");
    const config = providerConfig({
      type: "openai-compatible",
      baseURL: "https://api.openai.com/v1",
      cache: { dialect: "openai" },
    });
    const provider = factory({ name: "openai", apiKey: "sk-test", config });

    expect(provider.cacheSupport).toBe("signal");
    expect(provider.cacheCallOptions?.(cache({ dialect: "openai", key: "s-1" }))).toEqual({
      openai: { prompt_cache_key: "s-1" },
    });
  });

  test("a local runtime reports an unknown cache and stays silent", async () => {
    const factory = await load("openai-compatible");
    const provider = factory({
      name: "ollama",
      apiKey: "",
      config: providerConfig({ type: "openai-compatible", baseURL: "http://localhost:11434/v1" }),
    });

    expect(provider.cacheSupport).toBe("unknown");
    expect(provider.cacheCallOptions?.(cache({ key: "s-1" }))).toBeUndefined();
  });
});
