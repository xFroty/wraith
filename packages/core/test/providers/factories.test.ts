import { describe, expect, test } from "bun:test";
import type { ProviderConfig } from "../../src/config/schema";
import { isAgentError } from "../../src/errors";
import { builtinProviderFactories } from "../../src/providers/factories/index";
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
  test("ships openrouter and openai-compatible, and nothing is eagerly imported", () => {
    expect(Object.keys(builtinProviderFactories).sort()).toEqual([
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
