import { describe, expect, test } from "bun:test";
import { type ConfigInput, configSchema } from "../../src/config/schema";
import {
  DEFAULT_CACHE_OPTIONS,
  type CacheOptions,
  cacheOptionsFor,
  mergeProviderOptions,
} from "../../src/providers/cache";
import { createProviderRegistry } from "../../src/providers/registry";
import type { ProviderFactory } from "../../src/providers/types";

/**
 * Prompt caching has no visible failure mode: everything works, it just costs
 * ten times more. So the tests assert on what leaves the core — the options a
 * factory is handed and the provider options a call carries.
 */

interface Built {
  modelId: string;
  cache: CacheOptions | undefined;
}

function recordingFactory(built: Built[], withCallOptions = false): ProviderFactory {
  return (context) => ({
    languageModel: (modelId, cache) => {
      built.push({ modelId, cache });
      return { modelId } as never;
    },
    ...(withCallOptions
      ? {
          cacheCallOptions: (cache: CacheOptions) =>
            cache.key === undefined ? undefined : { [context.name]: { prompt_cache_key: cache.key } },
        }
      : {}),
  });
}

function registryFor(input: ConfigInput, built: Built[] = [], withCallOptions = false) {
  return createProviderRegistry(configSchema.parse(input), () => undefined, {
    factories: { stub: async () => recordingFactory(built, withCallOptions) },
  });
}

const oneProvider: ConfigInput = { providers: { main: { type: "stub" } } };

describe("cache options from config", () => {
  test("caching is on by default, and the default TTL is an hour", () => {
    const config = configSchema.parse(oneProvider);
    expect(cacheOptionsFor(config, "main")).toEqual(DEFAULT_CACHE_OPTIONS);
  });

  test("a provider entry overrides the global settings", () => {
    const config = configSchema.parse({
      providers: { main: { type: "stub", cache: { ttl: "5m", dialect: "openai" } } },
      cache: { ttl: "24h" },
    });

    expect(cacheOptionsFor(config, "main")).toEqual({
      enabled: true,
      ttl: "5m",
      dialect: "openai",
    });
  });

  test("disabling globally disables a provider that says nothing", () => {
    const config = configSchema.parse({ ...oneProvider, cache: { enabled: false } });
    expect(cacheOptionsFor(config, "main").enabled).toBe(false);
  });

  test("a provider may keep caching that the global setting turned off", () => {
    const config = configSchema.parse({
      providers: { main: { type: "stub", cache: { enabled: true } } },
      cache: { enabled: false },
    });
    expect(cacheOptionsFor(config, "main").enabled).toBe(true);
  });

  test("an over-long routing key is dropped rather than truncated", () => {
    const config = configSchema.parse(oneProvider);
    expect(cacheOptionsFor(config, "main", "x".repeat(257)).key).toBeUndefined();
    expect(cacheOptionsFor(config, "main", "x".repeat(256)).key).toHaveLength(256);
    expect(cacheOptionsFor(config, "main", "").key).toBeUndefined();
  });
});

describe("merging provider options", () => {
  test("what the user wrote in a profile beats what we derived", () => {
    const merged = mergeProviderOptions(
      { openai: { prompt_cache_key: "derived", prompt_cache_retention: "24h" } },
      { openai: { prompt_cache_key: "mine" } },
    );

    expect(merged).toEqual({
      openai: { prompt_cache_key: "mine", prompt_cache_retention: "24h" },
    });
  });

  test("either side missing leaves the other untouched", () => {
    const derived = { openai: { prompt_cache_key: "a" } };
    expect(mergeProviderOptions(derived, undefined)).toEqual(derived);
    expect(mergeProviderOptions(undefined, derived)).toEqual(derived);
    expect(mergeProviderOptions(undefined, undefined)).toBeUndefined();
  });
});

describe("resolve wires caching to the provider", () => {
  test("the model is built with the settings the config asks for", async () => {
    const built: Built[] = [];
    await registryFor(
      { providers: { main: { type: "stub", cache: { ttl: "5m" } } } },
      built,
    ).resolve("main:vendor/model", { cacheKey: "session-1" });

    expect(built).toHaveLength(1);
    expect(built[0]?.cache).toEqual({ enabled: true, ttl: "5m", key: "session-1" });
  });

  test("two sessions resolved from one registry get different routing keys", async () => {
    const registry = registryFor(oneProvider, [], true);

    const first = await registry.resolve("main:vendor/model", { cacheKey: "session-1" });
    const second = await registry.resolve("main:vendor/model", { cacheKey: "session-2" });

    // The bug this guards against never shows up with a single session: a key
    // parked in the shared provider client would make these two identical.
    expect(first.settings.providerOptions).toEqual({ main: { prompt_cache_key: "session-1" } });
    expect(second.settings.providerOptions).toEqual({ main: { prompt_cache_key: "session-2" } });
  });

  test("a factory that knows nothing about caching adds no fields at all", async () => {
    const resolved = await registryFor(oneProvider).resolve("main:vendor/model", {
      cacheKey: "session-1",
    });
    expect(resolved.settings.providerOptions).toBeUndefined();
  });

  test("without a session the routing key is simply absent", async () => {
    const resolved = await registryFor(oneProvider, [], true).resolve("main:vendor/model");
    expect(resolved.settings.providerOptions).toBeUndefined();
  });

  test("a profile's own provider options survive the merge", async () => {
    const registry = registryFor(
      {
        providers: { main: { type: "stub" } },
        models: { careful: { model: "main:vendor/model", providerOptions: { main: { logprobs: true } } } },
      },
      [],
      true,
    );

    const resolved = await registry.resolve("careful", { cacheKey: "session-1" });
    expect(resolved.settings.providerOptions).toEqual({
      main: { prompt_cache_key: "session-1", logprobs: true },
    });
  });
});
