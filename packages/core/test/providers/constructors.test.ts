import { describe, expect, test } from "bun:test";
import { generateText } from "ai";
import {
  capabilitiesFromTable,
  createProviderRegistry,
  fromAiSdk,
  isAgentError,
  memoryCredentialStore,
} from "@wraith-ai/core";
import { openaiCodex } from "@wraith-ai/core/providers/openai-codex";
import { openaiCompatible } from "@wraith-ai/core/providers/openai-compatible";
import { openrouter } from "@wraith-ai/core/providers/openrouter";

/**
 * Providers made in code, imported the way a host imports them: through the
 * package's subpaths. No request leaves the machine.
 */

describe("openrouter()", () => {
  test("hands out models that key each request by what the caller gives", () => {
    const model = openrouter({ apiKey: "sk-or-test" }).model("vendor/big");

    expect(model.ref).toBe("openrouter:vendor/big");
    expect(model.providerName).toBe("openrouter");
    expect(model.languageModel.modelId).toBe("vendor/big");
    expect(model.requestFields("session-1")).toEqual({
      providerOptions: {
        openrouter: { cache_control: { type: "ephemeral", ttl: "1h" }, session_id: "session-1" },
      },
    });
    expect(model.requestFields(undefined).providerOptions?.["openrouter"]?.["session_id"]).toBeUndefined();
  });

  test("caching switched off sends no cache fields", () => {
    const model = openrouter({ apiKey: "k", cache: { enabled: false } }).model("vendor/big");
    expect(model.requestFields("session-1")).toEqual({});
  });

  test("reads the window and the prices from its own catalog table", () => {
    const capabilities = capabilitiesFromTable({
      openrouter: {
        "vendor/big": { contextLimit: 1_000_000, inputPricePerMillion: 1, outputPricePerMillion: 2 },
      },
    });
    const model = openrouter({ apiKey: "k", name: "or", capabilities }).model("vendor/big");

    expect(model.ref).toBe("or:vendor/big");
    expect(model.contextLimit).toBe(1_000_000);
    expect(model.pricing).toMatchObject({ input: 1, output: 2 });
  });
});

describe("openaiCompatible()", () => {
  test("a local runtime takes no key and is sent no cache fields", () => {
    const model = openaiCompatible({ baseURL: "http://localhost:11434/v1", name: "ollama" }).model("llama3.2");
    expect(model.ref).toBe("ollama:llama3.2");
    expect(model.requestFields("session-1")).toEqual({});
  });

  test("declared OpenAI-shaped, it sends the routing key", () => {
    const provider = openaiCompatible({
      baseURL: "https://api.openai.com/v1",
      apiKey: "sk-test",
      name: "openai",
      cache: { dialect: "openai" },
    });
    expect(provider.model("gpt-5").requestFields("session-1")).toEqual({
      providerOptions: { openai: { prompt_cache_key: "session-1" } },
    });
  });
});

describe("openaiCodex()", () => {
  // The sign-in is read on the first request, so building stays synchronous.
  test("is built without a sign-in, and the request is what asks for one", async () => {
    const model = openaiCodex({
      credentials: memoryCredentialStore({}),
      baseURL: "http://127.0.0.1:9/codex",
    }).model("gpt-5.5");

    expect(model.requestFields("session-1").headers).toEqual({ "session-id": "session-1" });
    const error = await generateText({ model: model.languageModel, prompt: "hi", maxRetries: 0 }).catch(
      (e: unknown) => e,
    );
    expect(JSON.stringify(error)).toContain("not-signed-in");
  });
});

describe("fromAiSdk()", () => {
  test("any AI SDK provider, read against the catalog table it is named after", () => {
    const sdk = { languageModel: (modelId: string) => ({ provider: "mistral.chat", modelId }) as never };
    const capabilities = capabilitiesFromTable({ mistral: { "mistral-large": { contextLimit: 128_000 } } });
    const model = fromAiSdk("mistral", sdk, { capabilities }).model("mistral-large");

    expect(model.ref).toBe("mistral:mistral-large");
    expect(model.contextLimit).toBe(128_000);
    expect(model.requestFields("session-1")).toEqual({});
  });
});

describe("a registry of providers made in code", () => {
  test("names a model after the key it holds the provider under", async () => {
    const registry = createProviderRegistry({
      openrouter: openrouter({ apiKey: "k" }),
      local: openaiCompatible({ baseURL: "http://localhost:11434/v1" }),
    });

    const model = await registry.resolve("local:llama3.2");
    // The session records both, and a resume asks this registry for them again.
    expect(model.ref).toBe("local:llama3.2");
    expect(model.providerName).toBe("local");
    expect(isAgentError(await registry.resolve("llama3.2").catch((e: unknown) => e))).toBe(true);
  });
});
