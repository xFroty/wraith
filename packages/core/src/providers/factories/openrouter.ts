import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import type { ProviderFactory, ProviderInstance } from "../types";
import { modelsEndpointFor, requireApiKey } from "./shared";

const DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";

export const factory: ProviderFactory = (context): ProviderInstance => {
  const baseURL = context.config.baseURL ?? DEFAULT_BASE_URL;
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
    modelsEndpoint: modelsEndpointFor(baseURL),
  };
};
