import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { type LanguageModelMiddleware, wrapLanguageModel } from "ai";
import { WRAITH } from "../../app";
import type { CacheOptions, RequestFields } from "../cache";
import { type Provider, type ProviderOptions, providerFromFactory } from "../model";
import {
  type ExplicitEffort,
  explicitEffort,
  planTurnEfforts,
  type PromptMessage,
  TURN_EFFORT_MODELS,
} from "../turn-effort";
import type { ProviderFactory, ProviderInstance } from "../types";
import { modelsEndpointFor, requireApiKey } from "./shared";

const DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";

/** OpenRouter's own limit for the sticky-routing key. */
const MAX_SESSION_ID_LENGTH = 256;

/**
 * Marks where an effort change goes. The SDK keeps nothing of a system message
 * but its text, so the change travels as text and `fetch` turns it into the
 * field OpenRouter reads. The NUL keeps it from ever matching a real prompt.
 */
const TURN_SENTINEL = "\u0000turn-effort:";

/**
 * Caching, in this vendor's dialect, for one request. Exported so tests can
 * read the fields without an HTTP call. The SDK copies `providerOptions.openrouter`
 * into the body as it is.
 *
 * A top-level `cache_control` is Anthropic's automatic mode: the breakpoint
 * moves onto the last cacheable block as the conversation grows. Through
 * OpenRouter it also covers Bedrock, Vertex and Azure, so provider fallback
 * does not silently kill it.
 */
export function openrouterRequestFields(cache: CacheOptions): RequestFields {
  if (!cache.enabled) return {};

  // OpenRouter knows two TTLs; a 24h intent (an OpenAI notion) lands on the
  // longer one.
  const fields: Record<string, unknown> = {
    cache_control: { type: "ephemeral", ttl: cache.ttl === "5m" ? "5m" : "1h" },
  };
  // Sticky routing: keeps the follow-up request with the provider holding the
  // warm cache.
  if (cache.key !== undefined && cache.key.length <= MAX_SESSION_ID_LENGTH) {
    fields["session_id"] = cache.key;
  }
  return { providerOptions: { openrouter: fields } };
}

type CallParams = Parameters<NonNullable<LanguageModelMiddleware["transformParams"]>>[0]["params"];

function withRequestEffort(params: CallParams, effort: ExplicitEffort | undefined): CallParams {
  if (effort === undefined) return params;
  const own = params.providerOptions?.["openrouter"];
  return {
    ...params,
    providerOptions: { ...params.providerOptions, openrouter: { ...own, reasoning: { effort } } },
  };
}

const sentinelFor = (level: ExplicitEffort): PromptMessage => ({
  role: "system",
  content: `${TURN_SENTINEL}${level}`,
});

/**
 * `@openrouter/ai-sdk-provider` (3.0.0 and 3.1.0) never reads the portable
 * `reasoning`, so this middleware writes the effort into the request: from a
 * profile, or `"none"` from the classifier. It runs per call, not in
 * `resolve()`, because the classifier sets the effort on the call itself.
 *
 * A profile's own `providerOptions.openrouter.reasoning` wins whole, never
 * merged: OpenRouter takes `effort` or `max_tokens`, not both.
 */
export function openrouterEffort(perTurn: boolean): LanguageModelMiddleware {
  return {
    specificationVersion: "v4",
    async transformParams({ params }) {
      if (params.providerOptions?.["openrouter"]?.["reasoning"] !== undefined) return params;
      const current = explicitEffort(params.reasoning);

      if (perTurn) {
        const plan = planTurnEfforts(params.prompt, current, sentinelFor);
        if (plan !== undefined) return withRequestEffort({ ...params, prompt: plan.prompt }, plan.base);
      }
      return withRequestEffort(params, current);
    },
  };
}

function sentinelLevel(message: unknown): string | undefined {
  const { role, content } = (message ?? {}) as { role?: unknown; content?: unknown };
  if (role !== "system") return undefined;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content) && content.length === 1
        ? (content[0] as { text?: unknown }).text
        : undefined;
  return typeof text === "string" && text.startsWith(TURN_SENTINEL)
    ? text.slice(TURN_SENTINEL.length)
    : undefined;
}

/** The sentinel, in the form OpenRouter documents for Chat Completions. */
export function withTurnUpdates(body: string): string {
  if (!body.includes("turn-effort:")) return body;
  const parsed = JSON.parse(body) as { messages?: unknown[] };
  if (!Array.isArray(parsed.messages)) return body;

  parsed.messages = parsed.messages.map((message) => {
    const level = sentinelLevel(message);
    return level === undefined
      ? message
      : { role: "system", content: "", configuration_update: { reasoning: { effort: level } } };
  });
  return JSON.stringify(parsed);
}

const turnUpdatesFetch: typeof globalThis.fetch = Object.assign(
  async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) =>
    globalThis.fetch(
      input,
      typeof init?.body === "string" ? { ...init, body: withTurnUpdates(init.body) } : init,
    ),
  { preconnect: globalThis.fetch.preconnect },
);

export const factory: ProviderFactory = (context): ProviderInstance => {
  const baseURL = context.config.baseURL ?? DEFAULT_BASE_URL;
  let client: ReturnType<typeof createOpenRouter> | null = null;

  return {
    languageModel(modelId) {
      client ??= createOpenRouter({
        apiKey: requireApiKey(context),
        baseURL,
        headers: { "X-Title": (context.app ?? WRAITH).name, ...context.config.headers },
        ...context.config.options,
        fetch: turnUpdatesFetch,
      });
      return wrapLanguageModel({
        // Unconditional: without it OpenRouter returns no cost and no cache counters.
        model: client.chat(modelId, { usage: { include: true } }),
        middleware: openrouterEffort(TURN_EFFORT_MODELS.has(modelId)),
      });
    },
    requestFields: openrouterRequestFields,
    cacheSupport: "automatic",
    modelsEndpoint: modelsEndpointFor(baseURL),
  };
};

export interface OpenRouterOptions extends ProviderOptions {
  apiKey: string;
}

/** OpenRouter from code: `openrouter({ apiKey }).model("anthropic/claude-sonnet-5.5")`. */
export function openrouter(options: OpenRouterOptions): Provider {
  return providerFromFactory(factory, "openrouter", options);
}
