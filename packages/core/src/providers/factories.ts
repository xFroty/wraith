import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { AgentError } from "../errors";
import type { ProviderFactory, ProviderFactoryContext, ProviderInstance } from "./types";

/**
 * Built-in provider factories.
 *
 * `openai-compatible` is the workhorse for everything speaking the OpenAI wire
 * format — Ollama, LM Studio, vLLM, Together, in-house gateways — so a second
 * vendor rarely needs a second factory. Hosts can register their own.
 */

const OPENROUTER_DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";

function requireApiKey(context: ProviderFactoryContext): string {
  if (context.apiKey.trim() !== "") return context.apiKey;

  throw new AgentError(
    "config/missing-api-key",
    `Provider "${context.name}" has no API key. Set ${context.config.apiKeyEnv ?? "its key environment variable"} or providers.${context.name}.apiKey.`,
    { details: { provider: context.name, envVar: context.config.apiKeyEnv } },
  );
}

/**
 * The key is demanded when a model is built, not when the provider is — model
 * catalogues are public, and needing a key to discover models before you can
 * configure one would be a circle.
 */
const openrouterFactory: ProviderFactory = (context): ProviderInstance => {
  const baseURL = context.config.baseURL ?? OPENROUTER_DEFAULT_BASE_URL;
  let client: ReturnType<typeof createOpenRouter> | null = null;

  return {
    languageModel(modelId) {
      client ??= createOpenRouter({
        apiKey: requireApiKey(context),
        baseURL,
        headers: { "X-Title": "agent", ...context.config.headers },
        ...context.config.options,
      });
      return client.chat(modelId);
    },
    modelsEndpoint: `${baseURL.replace(/\/$/, "")}/models`,
  };
};

const openAICompatibleFactory: ProviderFactory = (context): ProviderInstance => {
  const baseURL = context.config.baseURL;
  if (baseURL === undefined) {
    throw new AgentError(
      "config/invalid",
      `Provider "${context.name}" is openai-compatible and needs providers.${context.name}.baseURL.`,
      { details: { provider: context.name } },
    );
  }

  const client = createOpenAICompatible({
    name: context.name,
    baseURL,
    // Local runtimes such as Ollama accept any key, so this one is optional.
    ...(context.apiKey === "" ? {} : { apiKey: context.apiKey }),
    headers: context.config.headers,
    ...context.config.options,
  });

  return {
    languageModel: (modelId) => client.chatModel(modelId),
    modelsEndpoint: `${baseURL.replace(/\/$/, "")}/models`,
  };
};

export const builtinProviderFactories: Record<string, ProviderFactory> = {
  openrouter: openrouterFactory,
  "openai-compatible": openAICompatibleFactory,
};
