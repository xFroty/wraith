import { describe, expect, test } from "bun:test";
import type { ProviderConfig } from "../../src/config/schema";
import { isAgentError } from "../../src/errors";
import { builtinProviderFactories } from "../../src/providers/factories";

/**
 * Building a provider and asking it for a model exercises the real vendor
 * packages without making a request — enough to catch wiring mistakes.
 */

function providerConfig(overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return { type: "openrouter", headers: {}, options: {}, ...overrides };
}

describe("openrouter factory", () => {
  const factory = builtinProviderFactories.openrouter;

  test("builds a model and exposes the catalogue endpoint", () => {
    const provider = factory?.({
      name: "openrouter",
      apiKey: "sk-or-test",
      config: providerConfig(),
    });
    expect(provider?.languageModel("vendor/model").modelId).toBe("vendor/model");
    expect(provider?.modelsEndpoint).toBe("https://openrouter.ai/api/v1/models");
  });

  test("derives the catalogue endpoint from a custom baseURL", () => {
    const provider = factory?.({
      name: "openrouter",
      apiKey: "sk-or-test",
      config: providerConfig({ baseURL: "https://proxy.internal/v1/" }),
    });
    expect(provider?.modelsEndpoint).toBe("https://proxy.internal/v1/models");
  });

  test("exposes the catalogue without a key, so models stay discoverable", () => {
    const provider = factory?.({
      name: "openrouter",
      apiKey: "",
      config: providerConfig(),
    });
    expect(provider?.modelsEndpoint).toBe("https://openrouter.ai/api/v1/models");
  });

  test("demands the key when a model is built, and names the variable", () => {
    const provider = factory?.({
      name: "openrouter",
      apiKey: "  ",
      config: providerConfig({ apiKeyEnv: "OPENROUTER_API_KEY" }),
    });
    try {
      provider?.languageModel("vendor/model");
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
  const factory = builtinProviderFactories["openai-compatible"];

  test("builds a model against a local runtime without a key", () => {
    const provider = factory?.({
      name: "ollama",
      apiKey: "",
      config: providerConfig({ type: "openai-compatible", baseURL: "http://localhost:11434/v1" }),
    });
    expect(provider?.languageModel("llama3.2").modelId).toBe("llama3.2");
    expect(provider?.modelsEndpoint).toBe("http://localhost:11434/v1/models");
  });

  test("requires a baseURL, since there is no default endpoint", () => {
    try {
      factory?.({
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
