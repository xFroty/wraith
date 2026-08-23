import { describe, expect, test } from "bun:test";
import { type ConfigInput, configSchema } from "../../src/config/schema";
import { isAgentError } from "../../src/errors";
import { createProviderRegistry } from "../../src/providers/registry";
import type { ProviderFactory } from "../../src/providers/types";

/**
 * No network and no vendor SDK here: a stub factory proves the resolution
 * rules, which is where the logic actually lives. Real factories are covered
 * in factories.test.ts.
 */

const stubFactory: ProviderFactory = (context) => ({
  languageModel: (modelId) =>
    ({ modelId, provider: context.name, apiKey: context.apiKey }) as never,
  modelsEndpoint: "https://example.test/models",
});

function registryFor(input: ConfigInput, env: Record<string, string> = {}) {
  return createProviderRegistry(configSchema.parse(input), (name) => env[name], {
    factories: { stub: stubFactory },
  });
}

const twoProviders: ConfigInput = {
  providers: {
    main: { type: "stub" },
    local: { type: "stub" },
  },
};

describe("model reference resolution", () => {
  test("a profile name resolves to its provider, model and settings", () => {
    const registry = registryFor({
      providers: { main: { type: "stub" } },
      models: {
        careful: { model: "main:vendor/big", reasoning: "high", temperature: 0.1 },
      },
    });

    const resolved = registry.resolve("careful");
    expect(resolved.ref).toBe("careful");
    expect(resolved.providerName).toBe("main");
    expect(resolved.modelId).toBe("vendor/big");
    expect(resolved.settings).toEqual({ reasoning: "high", temperature: 0.1 });
  });

  test("a profile may be written as a bare string", () => {
    const registry = registryFor({
      providers: { main: { type: "stub" } },
      models: { quick: "main:vendor/small" },
    });

    const resolved = registry.resolve("quick");
    expect(resolved.modelId).toBe("vendor/small");
    expect(resolved.settings).toEqual({});
  });

  test("provider:model works without any profile", () => {
    const resolved = registryFor(twoProviders).resolve("local:llama3.2");
    expect(resolved.providerName).toBe("local");
    expect(resolved.modelId).toBe("llama3.2");
  });

  test("model ids keep their slashes — only the first colon splits", () => {
    const resolved = registryFor(twoProviders).resolve("main:anthropic/claude-opus-5");
    expect(resolved.modelId).toBe("anthropic/claude-opus-5");
  });

  test("a bare model id is allowed when exactly one provider is configured", () => {
    const registry = registryFor({ providers: { only: { type: "stub" } } });
    expect(registry.resolve("vendor/model").providerName).toBe("only");
  });

  test("a bare model id is rejected when several providers exist", () => {
    try {
      registryFor(twoProviders).resolve("vendor/model");
      throw new Error("expected resolve to throw");
    } catch (error) {
      expect(isAgentError(error)).toBe(true);
      if (!isAgentError(error)) return;
      expect(error.code).toBe("model/unknown-alias");
      expect(error.details.providers).toEqual(["main", "local"]);
    }
  });

  test("defaultModel is used when no reference is given", () => {
    const registry = registryFor({
      providers: { main: { type: "stub" } },
      models: { standard: "main:vendor/model" },
      defaultModel: "standard",
    });
    expect(registry.resolve().modelId).toBe("vendor/model");
  });

  test("no model anywhere yields an actionable error, not a guess", () => {
    try {
      registryFor({ providers: { main: { type: "stub" } } }).resolve();
      throw new Error("expected resolve to throw");
    } catch (error) {
      expect(isAgentError(error)).toBe(true);
      if (!isAgentError(error)) return;
      expect(error.code).toBe("model/not-configured");
      expect(error.message).toContain("agent models");
    }
  });

  test("an unknown provider names the ones that are configured", () => {
    try {
      registryFor(twoProviders).resolve("nope:model");
      throw new Error("expected resolve to throw");
    } catch (error) {
      expect(isAgentError(error)).toBe(true);
      if (!isAgentError(error)) return;
      expect(error.code).toBe("provider/unknown");
      expect(error.details.configured).toEqual(["main", "local"]);
    }
  });

  test("an unknown provider type lists the available types", () => {
    try {
      registryFor({ providers: { weird: { type: "no-such-type" } } }).resolve("weird:model");
      throw new Error("expected resolve to throw");
    } catch (error) {
      expect(isAgentError(error) && error.code).toBe("provider/unknown");
    }
  });
});

describe("api key resolution", () => {
  test("falls back to the conventional <NAME>_API_KEY variable", () => {
    const registry = registryFor({ providers: { main: { type: "stub" } } }, {
      MAIN_API_KEY: "from-convention",
    });
    expect(registry.resolve("main:model").model).toMatchObject({ apiKey: "from-convention" });
  });

  test("honours an explicit apiKeyEnv", () => {
    const registry = registryFor(
      { providers: { main: { type: "stub", apiKeyEnv: "CUSTOM_TOKEN" } } },
      { CUSTOM_TOKEN: "from-custom", MAIN_API_KEY: "ignored" },
    );
    expect(registry.resolve("main:model").model).toMatchObject({ apiKey: "from-custom" });
  });

  test("an inline key wins over the environment", () => {
    const registry = registryFor(
      { providers: { main: { type: "stub", apiKey: "inline" } } },
      { MAIN_API_KEY: "from-env" },
    );
    expect(registry.resolve("main:model").model).toMatchObject({ apiKey: "inline" });
  });

  test("a broken provider does not prevent using a healthy one", () => {
    const registry = registryFor({
      providers: { good: { type: "stub" }, broken: { type: "no-such-type" } },
    });
    expect(registry.resolve("good:model").modelId).toBe("model");
  });
});

describe("listModels", () => {
  test("fetches the provider catalogue and authenticates with its key", async () => {
    const seen: { url: string; auth: unknown }[] = [];
    const registry = registryFor({ providers: { main: { type: "stub", apiKey: "secret" } } });

    const models = await registry.listModels("main", (async (url, init) => {
      seen.push({
        url: String(url),
        auth: (init?.headers as Record<string, string> | undefined)?.Authorization,
      });
      return new Response(JSON.stringify({ data: [{ id: "vendor/model" }] }), { status: 200 });
    }) as typeof globalThis.fetch);

    expect(models).toEqual([{ id: "vendor/model" }]);
    expect(seen[0]?.url).toBe("https://example.test/models");
    expect(seen[0]?.auth).toBe("Bearer secret");
  });

  test("a failing catalogue request reports the status", async () => {
    const registry = registryFor({ providers: { main: { type: "stub" } } });
    const failing = (async () =>
      new Response("nope", { status: 503 })) as unknown as typeof globalThis.fetch;

    try {
      await registry.listModels("main", failing);
      throw new Error("expected listModels to throw");
    } catch (error) {
      expect(isAgentError(error)).toBe(true);
      if (!isAgentError(error)) return;
      expect(error.code).toBe("provider/request-failed");
      expect(error.details.status).toBe(503);
    }
  });
});

describe("registry introspection", () => {
  test("reports configured providers and profiles", () => {
    const registry = registryFor({
      providers: { main: { type: "stub" }, local: { type: "stub" } },
      models: { fast: "local:small", careful: "main:big" },
    });
    expect(registry.providerNames()).toEqual(["main", "local"]);
    expect(registry.profileNames()).toEqual(["fast", "careful"]);
  });
});
