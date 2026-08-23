import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { AgentError } from "../../errors";
import type { ProviderFactory, ProviderInstance } from "../types";
import { modelsEndpointFor } from "./shared";

/**
 * The workhorse: Ollama, LM Studio, vLLM, Together and in-house gateways all
 * speak this protocol, so a second vendor rarely needs a second factory.
 */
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
    modelsEndpoint: modelsEndpointFor(baseURL),
  };
};
