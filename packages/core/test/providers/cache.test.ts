import { describe, expect, test } from "bun:test";
import { type ConfigInput, configSchema } from "../../src/config/schema";
import {
  DEFAULT_CACHE_OPTIONS,
  type CacheOptions,
  cacheOptionsFor,
  mergeProviderOptions,
  withRequestFields,
} from "../../src/providers/cache";
import { createProviderRegistry } from "../../src/providers/registry";
import type { ModelCallSettings, ProviderFactory } from "../../src/providers/types";

/**
 * Prompt caching has no visible failure mode: everything works, it just costs
 * ten times more. So the tests assert on what leaves the core — the options a
 * factory is handed and the provider options a call carries.
 */

function recordingFactory(seen: CacheOptions[], withFields = false): ProviderFactory {
  return (context) => ({
    languageModel: (modelId) => ({ modelId }) as never,
    ...(withFields
      ? {
          requestFields: (cache: CacheOptions) => {
            seen.push(cache);
            return cache.key === undefined
              ? {}
              : { providerOptions: { [context.name]: { prompt_cache_key: cache.key } } };
          },
        }
      : {}),
  });
}

function registryFor(input: ConfigInput, seen: CacheOptions[] = [], withFields = false) {
  return createProviderRegistry(configSchema.parse(input), {
    factories: { stub: async () => recordingFactory(seen, withFields) },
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

describe("a resolved model's request fields", () => {
  test("are built from the settings the config asks for, with the key given", async () => {
    const seen: CacheOptions[] = [];
    const resolved = await registryFor(
      { providers: { main: { type: "stub", cache: { ttl: "5m" } } } },
      seen,
      true,
    ).resolve("main:vendor/model");

    resolved.requestFields("session-1");
    expect(seen).toEqual([{ enabled: true, ttl: "5m", key: "session-1" }]);
  });

  test("one model keys any number of sessions", async () => {
    const resolved = await registryFor(oneProvider, [], true).resolve("main:vendor/model");

    // A key kept on the model or in the shared client would make these two
    // identical; it travels with each request instead.
    expect(resolved.requestFields("session-1")).toEqual({
      providerOptions: { main: { prompt_cache_key: "session-1" } },
    });
    expect(resolved.requestFields("session-2")).toEqual({
      providerOptions: { main: { prompt_cache_key: "session-2" } },
    });
  });

  test("a factory that knows nothing about caching adds no fields at all", async () => {
    const resolved = await registryFor(oneProvider).resolve("main:vendor/model");
    expect(resolved.requestFields("session-1")).toEqual({});
  });

  test("without a key the routing key is simply absent", async () => {
    const resolved = await registryFor(oneProvider, [], true).resolve("main:vendor/model");
    expect(resolved.requestFields(undefined)).toEqual({});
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

    const resolved = await registry.resolve("careful");
    expect(withRequestFields(resolved.settings, resolved.requestFields("session-1"))).toEqual({
      providerOptions: { main: { prompt_cache_key: "session-1", logprobs: true } },
    });
  });

  test("headers travel beside the body fields", () => {
    const settings: ModelCallSettings = { temperature: 0 };
    expect(withRequestFields(settings, { headers: { "session-id": "s-1" } })).toEqual({
      temperature: 0,
      headers: { "session-id": "s-1" },
    });
  });
});
