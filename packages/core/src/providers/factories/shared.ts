import { AgentError } from "../../errors";
import type { ProviderFactoryContext } from "../types";

/**
 * The key is demanded when a model is built, not when the provider is. Model
 * catalogues are public, and needing a key to discover models before a
 * provider can be configured would be circular.
 */
export function requireApiKey(context: ProviderFactoryContext): string {
  if (context.apiKey.trim() !== "") return context.apiKey;

  throw new AgentError(
    "config/missing-api-key",
    `Provider "${context.name}" has no API key. Set ${context.config.apiKeyEnv ?? "its key environment variable"} or providers.${context.name}.apiKey.`,
    { details: { provider: context.name, envVar: context.config.apiKeyEnv } },
  );
}

/** Model catalogues live at `<baseURL>/models` for every provider we support. */
export function modelsEndpointFor(baseURL: string): string {
  return `${baseURL.replace(/\/$/, "")}/models`;
}
