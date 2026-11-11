import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { AgentError } from "../../errors";
import type { CacheOptions, ProviderOptionsMap } from "../cache";
import { type Provider, type ProviderOptions, providerFromFactory } from "../model";
import type { ProviderFactory, ProviderInstance } from "../types";
import { modelsEndpointFor } from "./shared";

/**
 * Ollama, LM Studio, vLLM, Together and in-house gateways all speak this
 * protocol, so a second vendor rarely needs a second factory.
 */

/**
 * Cache fields for endpoints that really are OpenAI-shaped.
 *
 * Opt-in: `dialect` exists for this. Caching here is automatic, so these fields
 * buy a routing hint and a retention window, while vLLM answers an unrecognised
 * body field with a 400. Sent by default, they would turn a working local setup
 * into an error for no gain.
 *
 * They travel per request rather than per model because this provider takes no
 * per-model settings, and the SDK forwards `providerOptions` keys it does not
 * know straight into the request body (verified against 3.0.35).
 */
export function openaiCacheCallOptions(
  providerName: string,
  cache?: CacheOptions,
): ProviderOptionsMap | undefined {
  if (cache?.enabled !== true || cache.dialect !== "openai") return undefined;

  const fields: Record<string, unknown> = {};
  if (cache.key !== undefined) fields.prompt_cache_key = cache.key;
  // The only retention this dialect has is "in_memory" or "24h"; 5m and 1h are
  // Anthropic's notion and have nothing to map onto here.
  if (cache.ttl === "24h") fields.prompt_cache_retention = "24h";

  return Object.keys(fields).length === 0 ? undefined : { [providerName]: fields };
}

export const factory: ProviderFactory = (context): ProviderInstance => {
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
    cacheSupport: context.config.cache?.dialect === "openai" ? "signal" : "unknown",
    requestFields: (cache) => {
      const providerOptions = openaiCacheCallOptions(context.name, cache);
      return providerOptions === undefined ? {} : { providerOptions };
    },
    modelsEndpoint: modelsEndpointFor(baseURL),
    // The adapter sends a `content` tool result through `JSON.stringify` (3.0.35).
    imagesInToolResults: false,
  };
};

export interface OpenAICompatibleOptions extends ProviderOptions {
  baseURL: string;
  /** Optional: a local runtime takes any key or none. */
  apiKey?: string;
}

/** An OpenAI-shaped endpoint from code: `openaiCompatible({ name: "ollama", baseURL }).model("qwen3")`. */
export function openaiCompatible(options: OpenAICompatibleOptions): Provider {
  return providerFromFactory(factory, "openai-compatible", options);
}
