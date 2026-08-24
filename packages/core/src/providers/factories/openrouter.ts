import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import type { CacheOptions } from "../cache";
import type { ProviderFactory, ProviderInstance } from "../types";
import { modelsEndpointFor, requireApiKey } from "./shared";

const DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";

/** OpenRouter's own limit for the sticky-routing key. */
const MAX_SESSION_ID_LENGTH = 256;

interface OpenRouterCacheSettings {
  usage: { include: boolean };
  cache_control?: { type: "ephemeral"; ttl?: "5m" | "1h" };
  extraBody?: Record<string, unknown>;
}

/**
 * Caching, in this vendor's dialect. Exported so a test can read what we send
 * without standing up an HTTP call.
 *
 * A top-level `cache_control` is Anthropic's *automatic* mode: the breakpoint
 * moves itself onto the last cacheable block as the conversation grows, which
 * is exactly what a multi-turn agent wants. Through OpenRouter it also covers
 * Bedrock, Vertex and Azure, so provider fallback does not silently kill it.
 *
 * `usage.include` is unconditional: without it OpenRouter returns no cache
 * counters, and a cache nobody can measure is a cache nobody can trust.
 */
export function openrouterCacheSettings(cache?: CacheOptions): OpenRouterCacheSettings {
  const settings: OpenRouterCacheSettings = { usage: { include: true } };
  if (cache?.enabled !== true) return settings;

  // OpenRouter knows two TTLs; a 24h intent (an OpenAI notion) lands on the
  // longest thing this vendor can actually do.
  settings.cache_control = { type: "ephemeral", ttl: cache.ttl === "5m" ? "5m" : "1h" };

  if (cache.key !== undefined && cache.key.length <= MAX_SESSION_ID_LENGTH) {
    // Sticky routing: keeps the follow-up request on the machine holding the
    // warm cache. Safe here because a model object belongs to one session.
    settings.extraBody = { session_id: cache.key };
  }

  return settings;
}

export const factory: ProviderFactory = (context): ProviderInstance => {
  const baseURL = context.config.baseURL ?? DEFAULT_BASE_URL;
  let client: ReturnType<typeof createOpenRouter> | null = null;

  return {
    languageModel(modelId, cache) {
      client ??= createOpenRouter({
        apiKey: requireApiKey(context),
        baseURL,
        headers: { "X-Title": "agent", ...context.config.headers },
        ...context.config.options,
      });
      return client.chat(modelId, openrouterCacheSettings(cache));
    },
    cacheSupport: "automatic",
    modelsEndpoint: modelsEndpointFor(baseURL),
  };
};
