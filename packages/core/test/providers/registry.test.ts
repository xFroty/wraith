import { describe, expect, spyOn, test } from "bun:test";
import { APP_NAME } from "../../src/app";
import { type ConfigInput, configSchema, INHERIT_MODEL } from "../../src/config/schema";
import { isAgentError } from "../../src/errors";
import { capabilitiesFromTable } from "../../src/providers/capabilities";
import { type Model, type Provider, toModel } from "../../src/providers/model";
import {
  createProviderRegistry,
  registryFromConfig,
  resolveAuxiliaryModel,
} from "../../src/providers/registry";
import { memoryCredentialStore, type OAuthMethod } from "../../src/providers/oauth";
import type { ProviderFactory } from "../../src/providers/types";
import { bundledTableLoaders } from "../../src/snapshot/table";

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

function registryFor(
  input: ConfigInput,
  env: Record<string, string> = {},
  extra: Parameters<typeof registryFromConfig>[1] = {},
) {
  return registryFromConfig(configSchema.parse(input), {
    env: (name) => env[name],
    factories: { stub: async () => stubFactory },
    ...extra,
  });
}

const twoProviders: ConfigInput = {
  providers: {
    main: { type: "stub" },
    local: { type: "stub" },
  },
};

describe("the model a side mechanism runs on", () => {
  const registry = () =>
    registryFor({
      providers: { main: { type: "stub" }, cheap: { type: "stub" } },
      models: { big: "main:vendor/big", small: "cheap:vendor/small" },
      defaultModel: "big",
    });

  /**
   * The regression this exists for: `compaction.model` was in the schema, in
   * `config show` and in a test of the schema, and no code read it — so setting
   * it changed nothing and nothing said so. One resolver, used by everything
   * that runs beside the conversation, is the fix.
   */
  test("a named profile is honoured rather than quietly ignored", async () => {
    const resolved = await resolveAuxiliaryModel(registry(), {
      ref: "small",
      inheritFrom: "big",
    });

    expect(resolved.ref).toBe("small");
    expect(resolved.modelId).toBe("vendor/small");
    expect(resolved.providerName).toBe("cheap");
  });

  test("inherit means the reference the run itself is using", async () => {
    const resolved = await resolveAuxiliaryModel(registry(), {
      ref: INHERIT_MODEL,
      inheritFrom: "big",
    });

    expect(resolved.modelId).toBe("vendor/big");
  });

  test("it may sit on a different provider than the run, which is not a special case", async () => {
    const resolved = await resolveAuxiliaryModel(registry(), {
      ref: "cheap:vendor/tiny",
      inheritFrom: "big",
    });

    expect(resolved.providerName).toBe("cheap");
    expect(resolved.modelId).toBe("vendor/tiny");
  });

  test("with no run model to inherit, it fails with a message about configuration", async () => {
    const failure = await resolveAuxiliaryModel(registry(), {
      ref: INHERIT_MODEL,
      inheritFrom: "",
    }).then(
      () => null,
      (error: unknown) => error,
    );

    expect(isAgentError(failure) && failure.code).toBe("model/not-configured");
  });
});

describe("model reference resolution", () => {
  test("a profile name resolves to its provider, model and settings", async () => {
    const registry = registryFor({
      providers: { main: { type: "stub" } },
      models: {
        careful: { model: "main:vendor/big", reasoning: "high", temperature: 0.1 },
      },
    });

    const resolved = await registry.resolve("careful");
    expect(resolved.ref).toBe("careful");
    expect(resolved.providerName).toBe("main");
    expect(resolved.modelId).toBe("vendor/big");
    expect(resolved.settings).toEqual({ reasoning: "high", temperature: 0.1 });
  });

  /** `/effort` over whatever the profile says, and on a bare ref too. */
  test("an effort asked for wins over the profile's, and reaches a bare ref", async () => {
    const registry = registryFor({
      providers: { main: { type: "stub" } },
      models: { careful: { model: "main:vendor/big", reasoning: "high", temperature: 0.1 } },
    });

    expect((await registry.resolve("careful", { reasoning: "low" })).settings).toEqual({
      reasoning: "low",
      temperature: 0.1,
    });
    expect((await registry.resolve("careful", { reasoning: "provider-default" })).settings).toEqual({
      temperature: 0.1,
    });
    expect((await registry.resolve("main:vendor/big", { reasoning: "xhigh" })).settings).toEqual({
      reasoning: "xhigh",
    });
    // Asked for nothing, the profile stands.
    expect((await registry.resolve("careful")).settings.reasoning).toBe("high");
  });

  test("a profile may be written as a bare string", async () => {
    const registry = registryFor({
      providers: { main: { type: "stub" } },
      models: { quick: "main:vendor/small" },
    });

    const resolved = await registry.resolve("quick");
    expect(resolved.modelId).toBe("vendor/small");
    expect(resolved.settings).toEqual({});
  });

  test("provider:model works without any profile", async () => {
    const resolved = await registryFor(twoProviders).resolve("local:llama3.2");
    expect(resolved.providerName).toBe("local");
    expect(resolved.modelId).toBe("llama3.2");
  });

  test("model ids keep their slashes — only the first colon splits", async () => {
    const resolved = await registryFor(twoProviders).resolve("main:anthropic/claude-opus-5");
    expect(resolved.modelId).toBe("anthropic/claude-opus-5");
  });

  test("a bare model id is allowed when exactly one provider is configured", async () => {
    const registry = registryFor({ providers: { only: { type: "stub" } } });
    expect((await registry.resolve("vendor/model")).providerName).toBe("only");
  });

  // `vendor/model:free` on OpenRouter.
  test("a colon after a slash belongs to the model id", async () => {
    const registry = registryFor({ providers: { only: { type: "stub" } } });

    const variant = await registry.resolve("vendor/model:free");
    expect(variant.providerName).toBe("only");
    expect(variant.modelId).toBe("vendor/model:free");

    expect((await registry.resolve("only:qwen2.5-coder:7b")).modelId).toBe("qwen2.5-coder:7b");
    expect(registryFor(twoProviders).resolve("vendor/model:free")).rejects.toThrow("Ambiguous model");
  });

  // A session resumed on a provider the config no longer has relies on this.
  test("a prefix without a slash is a provider, also when it is not configured", () => {
    const registry = registryFor({ providers: { only: { type: "stub" } } });
    expect(registry.resolve("gone:model")).rejects.toThrow("Unknown provider");
  });

  test("a bare model id is rejected when several providers exist", async () => {
    try {
      await registryFor(twoProviders).resolve("vendor/model");
      throw new Error("expected resolve to throw");
    } catch (error) {
      expect(isAgentError(error)).toBe(true);
      if (!isAgentError(error)) return;
      expect(error.code).toBe("model/unknown-alias");
      expect(error.details.providers).toEqual(["main", "local"]);
    }
  });

  test("defaultModel is used when no reference is given", async () => {
    const registry = registryFor({
      providers: { main: { type: "stub" } },
      models: { standard: "main:vendor/model" },
      defaultModel: "standard",
    });
    expect((await registry.resolve()).modelId).toBe("vendor/model");
  });

  test("no model anywhere yields an error a host can act on, not a guess", async () => {
    try {
      await registryFor({ providers: { main: { type: "stub" } } }).resolve();
      throw new Error("expected resolve to throw");
    } catch (error) {
      expect(isAgentError(error)).toBe(true);
      if (!isAgentError(error)) return;
      expect(error.code).toBe("model/not-configured");
      // No command in the text — those are the host's — and what it needs to
      // write one of its own in `details`.
      expect(error.message).not.toContain(APP_NAME);
      expect(error.message).not.toContain("--model");
      expect(error.details).toEqual({ profiles: [], providers: ["main"] });
    }
  });

  test("an unknown provider names the ones that are configured", async () => {
    try {
      await registryFor(twoProviders).resolve("nope:model");
      throw new Error("expected resolve to throw");
    } catch (error) {
      expect(isAgentError(error)).toBe(true);
      if (!isAgentError(error)) return;
      expect(error.code).toBe("provider/unknown");
      expect(error.details.configured).toEqual(["main", "local"]);
    }
  });

  test("an unknown provider type lists the available types", async () => {
    try {
      await registryFor({ providers: { weird: { type: "no-such-type" } } }).resolve("weird:model");
      throw new Error("expected resolve to throw");
    } catch (error) {
      expect(isAgentError(error)).toBe(true);
      if (!isAgentError(error)) return;
      expect(error.code).toBe("provider/unknown");
      expect(error.details.available).toContain("openrouter");
    }
  });
});

describe("lazy factory loading", () => {
  test("a provider SDK is only loaded when its provider is used", async () => {
    let loaded = 0;
    const registry = registryFor(
      { providers: { main: { type: "counted" }, unused: { type: "counted" } } },
      {},
      {
        factories: {
          counted: async () => {
            loaded += 1;
            return stubFactory;
          },
        },
      },
    );

    expect(loaded).toBe(0);
    await registry.resolve("main:model");
    expect(loaded).toBe(1);

    await registry.resolve("main:other");
    expect(loaded).toBe(1);
  });

  test("two resolves at once share one build", async () => {
    let built = 0;
    const registry = registryFor({ providers: { main: { type: "counted" } } }, {}, {
      factories: {
        counted: async () => (context) => {
          built += 1;
          return stubFactory(context);
        },
      },
    });

    await Promise.all([registry.resolve("main:a"), registry.resolve("main:b")]);
    expect(built).toBe(1);
  });

  // A package installed after the first failure must not need a restart.
  test("a build that failed is tried again on the next resolve", async () => {
    let attempts = 0;
    const registry = registryFor({ providers: { main: { type: "flaky" } } }, {}, {
      factories: {
        flaky: async () => {
          attempts += 1;
          if (attempts === 1) throw new Error("Cannot find module '@ai-sdk/flaky'");
          return stubFactory;
        },
      },
    });

    expect(registry.resolve("main:model")).rejects.toThrow("SDK package");
    expect((await registry.resolve("main:model")).modelId).toBe("model");
    expect(attempts).toBe(2);
  });

  test("a loader that throws reports a missing package, not a stack trace", async () => {
    const registry = registryFor({ providers: { main: { type: "broken" } } }, {}, {
      factories: {
        broken: async () => {
          throw new Error("Cannot find module '@ai-sdk/nope'");
        },
      },
    });

    try {
      await registry.resolve("main:model");
      throw new Error("expected resolve to throw");
    } catch (error) {
      expect(isAgentError(error)).toBe(true);
      if (!isAgentError(error)) return;
      expect(error.code).toBe("provider/load-failed");
      expect(error.message).toContain("SDK package");
    }
  });
});

describe("api key resolution", () => {
  test("falls back to the conventional <NAME>_API_KEY variable", async () => {
    const registry = registryFor({ providers: { main: { type: "stub" } } }, {
      MAIN_API_KEY: "from-convention",
    });
    expect((await registry.resolve("main:model")).languageModel).toMatchObject({
      apiKey: "from-convention",
    });
  });

  test("honours an explicit apiKeyEnv", async () => {
    const registry = registryFor(
      { providers: { main: { type: "stub", apiKeyEnv: "CUSTOM_TOKEN" } } },
      { CUSTOM_TOKEN: "from-custom", MAIN_API_KEY: "ignored" },
    );
    expect((await registry.resolve("main:model")).languageModel).toMatchObject({ apiKey: "from-custom" });
  });

  // Reversed. The old order silently ignored `KEY=… wraith run`
  // whenever a key sat in a config file, which is the one form CI reaches for.
  test("the environment wins over an inline key", async () => {
    const registry = registryFor(
      { providers: { main: { type: "stub", apiKey: "inline" } } },
      { MAIN_API_KEY: "from-env" },
    );
    expect((await registry.resolve("main:model")).languageModel).toMatchObject({ apiKey: "from-env" });
    expect(registry.keyOrigin("main")).toEqual({ source: "env", variable: "MAIN_API_KEY" });
  });

  /**
   * The multi-tenant case, and the reason the inline key stays in the order.
   *
   * A host that reads no environment keeps its own key whatever the operator's
   * machine has exported — leaving `env` out is the defence.
   */
  test("a host that reads no environment keeps its own key", async () => {
    const registry = registryFromConfig(
      configSchema.parse({ providers: { main: { type: "stub", apiKey: "tenant-key" } } }),
      { factories: { stub: async () => stubFactory } },
    );
    expect((await registry.resolve("main:model")).languageModel).toMatchObject({ apiKey: "tenant-key" });
    expect(registry.keyOrigin("main")).toEqual({ source: "config" });
  });

  test("an empty environment variable does not shadow a configured key", async () => {
    const registry = registryFor(
      { providers: { main: { type: "stub", apiKey: "inline" } } },
      { MAIN_API_KEY: "" },
    );
    expect((await registry.resolve("main:model")).languageModel).toMatchObject({ apiKey: "inline" });
    expect(registry.keyOrigin("main")).toEqual({ source: "config" });
  });

  test("with no key anywhere, the origin names the variable to set", () => {
    const registry = registryFor({ providers: { main: { type: "stub" } } });
    expect(registry.keyOrigin("main")).toEqual({ source: "none", variable: "MAIN_API_KEY" });
  });

  test("a broken provider does not prevent using a healthy one", async () => {
    const registry = registryFor({
      providers: { good: { type: "stub" }, broken: { type: "no-such-type" } },
    });
    expect((await registry.resolve("good:model")).modelId).toBe("model");
  });
});

describe("whether a provider needs a sign-in", () => {
  const method: OAuthMethod = {
    begin: async () => {
      throw new Error("not in this test");
    },
    refresh: async (current) => current,
  };
  const config = configSchema.parse({
    providers: { codex: { type: "signs-in" }, other: { type: "signs-in" }, main: { type: "stub" } },
  });

  test("one that signs in needs it until a sign-in is kept under its name", async () => {
    const registry = registryFromConfig(config, {
      factories: { stub: async () => stubFactory, "signs-in": async () => stubFactory },
      oauthMethods: { "signs-in": async () => method },
      credentials: memoryCredentialStore({ codex: { access: "a", refresh: "r", expires: 0 } }),
    });

    // Expired still counts: the next request refreshes it.
    expect(await registry.needsSignIn("codex")).toBe(false);
    expect(await registry.needsSignIn("other")).toBe(true);
  });

  test("one that takes a key never does, and an unknown name is an error", async () => {
    const registry = registryFromConfig(config, { factories: { stub: async () => stubFactory } });

    expect(await registry.needsSignIn("main")).toBe(false);
    const error = await registry.needsSignIn("nobody").catch((e: unknown) => e);
    expect(isAgentError(error) && error.code).toBe("provider/unknown");
  });

  // Nowhere to keep one means it can never be signed in, so it still needs one.
  test("with no credential store, one that signs in needs it", async () => {
    const registry = registryFromConfig(config, { oauthMethods: { "signs-in": async () => method } });
    expect(await registry.needsSignIn("codex")).toBe(true);
  });
});

describe("capabilities", () => {
  test("resolution reports nothing by default, and blocks nothing", async () => {
    const registry = registryFor({ providers: { main: { type: "stub" } } });
    expect((await registry.resolve("main:anything")).info).toBeNull();
  });

  test("a capability source is surfaced on the resolved model", async () => {
    const registry = registryFor({ providers: { main: { type: "stub" } } }, {}, {
      capabilities: capabilitiesFromTable({
        main: { "vendor/big": { contextLimit: 1_000_000, reasoningEfforts: ["low", "max"] } },
      }),
    });

    expect((await registry.resolve("main:vendor/big")).info).toEqual({
      contextLimit: 1_000_000,
      reasoningEfforts: ["low", "max"],
    });
    expect((await registry.resolve("main:vendor/unknown")).info).toBeNull();
  });

  test("the window and the prices come from the catalog", async () => {
    const registry = registryFor({ providers: { main: { type: "stub" } } }, {}, {
      capabilities: capabilitiesFromTable({
        main: { "vendor/big": { contextLimit: 200_000, inputPricePerMillion: 3, outputPricePerMillion: 15 } },
      }),
    });

    const resolved = await registry.resolve("main:vendor/big");
    expect(resolved.contextLimit).toBe(200_000);
    expect(resolved.pricing).toMatchObject({ input: 3, output: 15 });
  });

  test("a profile's own prices win over the catalog's", async () => {
    const registry = registryFor(
      {
        providers: { main: { type: "stub" } },
        models: { mine: { model: "main:vendor/big", pricing: { input: 1, output: 2 } } },
      },
      {},
      {
        capabilities: capabilitiesFromTable({
          main: { "vendor/big": { inputPricePerMillion: 3, outputPricePerMillion: 15 } },
        }),
      },
    );

    expect((await registry.resolve("mine")).pricing).toMatchObject({ input: 1, output: 2 });
    expect((await registry.resolve("main:vendor/big")).pricing).toMatchObject({ input: 3, output: 15 });
  });

  test("a profile's own window wins over the catalog's, and gives one to a model it does not know", async () => {
    const registry = registryFor(
      {
        providers: { main: { type: "stub" } },
        models: {
          mine: { model: "main:vendor/big", contextLimit: 64_000 },
          local: { model: "main:vendor/unknown", contextLimit: 32_000 },
        },
      },
      {},
      { capabilities: capabilitiesFromTable({ main: { "vendor/big": { contextLimit: 200_000 } } }) },
    );

    expect((await registry.resolve("mine")).contextLimit).toBe(64_000);
    expect((await registry.resolve("main:vendor/big")).contextLimit).toBe(200_000);
    expect((await registry.resolve("local")).contextLimit).toBe(32_000);
    expect((await registry.resolve("main:vendor/unknown")).contextLimit).toBeUndefined();
  });
});

describe("a registry made from config without a catalog", () => {
  /**
   * The checkout's tables are empty stubs, so the loader is replaced: what is
   * under test is that the registry reads its type's table, and only on demand.
   */
  function withBundledTable(rows: Record<string, { contextLimit: number }>) {
    const loaders = bundledTableLoaders as Record<string, () => Promise<ReturnType<typeof capabilitiesFromTable>>>;
    return spyOn(loaders, "openrouter").mockImplementation(async () => capabilitiesFromTable({ openrouter: rows }));
  }

  const config: ConfigInput = {
    providers: { openrouter: { type: "openrouter" }, local: { type: "stub" } },
  };
  const stubAsOpenRouter = { factories: { stub: async () => stubFactory, openrouter: async () => stubFactory } };

  test("a built-in type reads the table bundled for it, once, when the provider is first used", async () => {
    const loader = withBundledTable({ "vendor/big": { contextLimit: 200_000 } });
    try {
      const registry = registryFor(config, {}, stubAsOpenRouter);
      expect(loader).not.toHaveBeenCalled();

      expect((await registry.resolve("openrouter:vendor/big")).contextLimit).toBe(200_000);
      expect((await registry.resolve("openrouter:vendor/big")).contextLimit).toBe(200_000);
      expect(loader).toHaveBeenCalledTimes(1);
    } finally {
      loader.mockRestore();
    }
  });

  test("a given catalog wins, and the bundled table is never loaded", async () => {
    const loader = withBundledTable({ "vendor/big": { contextLimit: 200_000 } });
    try {
      const capabilities = capabilitiesFromTable({ openrouter: { "vendor/big": { contextLimit: 64_000 } } });
      const registry = registryFor(config, {}, { ...stubAsOpenRouter, capabilities });

      expect((await registry.resolve("openrouter:vendor/big")).contextLimit).toBe(64_000);
      expect(loader).not.toHaveBeenCalled();
    } finally {
      loader.mockRestore();
    }
  });

  test("a type with no bundled table knows no window", async () => {
    const registry = registryFor(config, {}, stubAsOpenRouter);
    expect((await registry.resolve("local:vendor/big")).contextLimit).toBeUndefined();
  });
});

describe("a registry made in code", () => {
  /** A provider of one's own: any object with a name and `model`. */
  function handMade(name: string, seen: string[] = []): Provider {
    return {
      name,
      model(modelId, overrides = {}) {
        seen.push(modelId);
        return {
          ...toModel({ provider: name, modelId } as never),
          settings: overrides.settings ?? {},
        };
      },
    };
  }

  test("resolves provider:model through the provider it holds", async () => {
    const registry = createProviderRegistry({ main: handMade("main"), local: handMade("local") });

    const resolved = await registry.resolve("local:llama3.2", { reasoning: "high" });
    expect(resolved.providerName).toBe("local");
    expect(resolved.modelId).toBe("llama3.2");
    expect(resolved.settings).toEqual({ reasoning: "high" });
    expect(registry.providerNames()).toEqual(["main", "local"]);
  });

  // The session records it, and a resume asks for it again.
  test("the model keeps the reference it was asked by, even from a provider that drops it", async () => {
    const registry = createProviderRegistry({ only: handMade("only") });
    const resolved: Model = await registry.resolve("vendor/model");
    expect(resolved.ref).toBe("vendor/model");
  });

  test("a provider made on first use is made once, and only when asked for", async () => {
    let made = 0;
    const registry = createProviderRegistry({
      main: handMade("main"),
      later: async () => {
        made += 1;
        return handMade("later");
      },
    });

    await registry.resolve("main:model");
    expect(made).toBe(0);
    await Promise.all([registry.resolve("later:a"), registry.resolve("later:b")]);
    expect(made).toBe(1);
  });

  test("an unknown provider names the ones it holds", async () => {
    const error = await createProviderRegistry({ main: handMade("main") })
      .resolve("nope:model")
      .catch((e: unknown) => e);
    expect(isAgentError(error) && error.code).toBe("provider/unknown");
    expect(isAgentError(error) && error.details.configured).toEqual(["main"]);
  });
});

describe("listModels", () => {
  test("fetches the provider catalogue and authenticates with its key", async () => {
    const seen: { url: string; auth: unknown }[] = [];
    const registry = registryFor({ providers: { main: { type: "stub", apiKey: "secret" } } });

    const models = await registry.listModels("main", (async (
      url: string,
      init?: { headers?: Record<string, string> },
    ) => {
      seen.push({ url: String(url), auth: init?.headers?.Authorization });
      return new Response(JSON.stringify({ data: [{ id: "vendor/model" }] }), { status: 200 });
    }) as unknown as typeof globalThis.fetch);

    expect(models).toEqual([{ id: "vendor/model" }]);
    expect(seen[0]?.url).toBe("https://example.test/models");
    expect(seen[0]?.auth).toBe("Bearer secret");
  });

  test("an unreachable provider names the endpoint instead of a socket error", async () => {
    const registry = registryFor({ providers: { main: { type: "stub" } } });
    const refused = (async () => {
      throw new TypeError("Unable to connect");
    }) as unknown as typeof globalThis.fetch;

    try {
      await registry.listModels("main", refused);
      throw new Error("expected listModels to throw");
    } catch (error) {
      expect(isAgentError(error)).toBe(true);
      if (!isAgentError(error)) return;
      expect(error.code).toBe("provider/request-failed");
      expect(error.message).toContain("https://example.test/models");
      expect(error.details.provider).toBe("main");
    }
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
