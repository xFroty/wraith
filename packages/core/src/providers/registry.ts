import { type Config, defaultApiKeyEnv } from "../config/schema";
import { AgentError } from "../errors";
import { type CatalogModel, parseModelCatalog } from "./catalog";
import { builtinProviderFactories } from "./factories";
import {
  type ProviderFactory,
  type ProviderInstance,
  type ResolvedModel,
  settingsFromProfile,
} from "./types";

/**
 * Resolves a model reference to a ready-to-call model.
 *
 * A reference is one of, in this order:
 *   1. a profile name from config.models  ("default", "cheap", "reviewer")
 *   2. "provider:model"                   ("openrouter:anthropic/claude-opus-5")
 *   3. a bare model id, when exactly one provider is configured
 *
 * The separator is ":" to match AI SDK's own registry convention; model ids
 * keep their slashes, so splitting on the first colon is unambiguous.
 */

export const PROVIDER_SEPARATOR = ":";

export interface ProviderRegistryOptions {
  /** Extra factories, merged over the built-ins. Lets a host add vendors. */
  factories?: Record<string, ProviderFactory>;
}

export interface ProviderRegistry {
  providerNames(): string[];
  profileNames(): string[];
  provider(name: string): ProviderInstance;
  resolve(ref?: string): ResolvedModel;
  /** Asks the provider which models it currently offers. Never cached here. */
  listModels(name: string, fetchImpl?: typeof globalThis.fetch): Promise<CatalogModel[]>;
}

interface ProviderEntry {
  name: string;
  apiKey: string;
  instance: ProviderInstance | null;
}

export function createProviderRegistry(
  config: Config,
  resolveEnv: (variable: string) => string | undefined,
  options: ProviderRegistryOptions = {},
): ProviderRegistry {
  const factories = { ...builtinProviderFactories, ...options.factories };
  const providerNames = Object.keys(config.providers);
  const entries = new Map<string, ProviderEntry>();

  for (const [name, providerConfig] of Object.entries(config.providers)) {
    const envVar = providerConfig.apiKeyEnv ?? defaultApiKeyEnv(name);
    entries.set(name, {
      name,
      apiKey: providerConfig.apiKey ?? resolveEnv(envVar) ?? "",
      instance: null,
    });
  }

  /** Built lazily: a misconfigured provider must not break an unrelated one. */
  function instantiate(name: string): ProviderInstance {
    const entry = entries.get(name);
    const providerConfig = config.providers[name];
    if (entry === undefined || providerConfig === undefined) {
      throw new AgentError(
        "provider/unknown",
        `Unknown provider "${name}". Configured: ${providerNames.join(", ") || "(none)"}.`,
        { details: { requested: name, configured: providerNames } },
      );
    }
    if (entry.instance !== null) return entry.instance;

    const factory = factories[providerConfig.type];
    if (factory === undefined) {
      throw new AgentError(
        "provider/unknown",
        `Provider "${name}" has unknown type "${providerConfig.type}". Available types: ${Object.keys(factories).join(", ")}.`,
        { details: { provider: name, type: providerConfig.type } },
      );
    }

    const instance = factory({
      name,
      apiKey: entry.apiKey,
      config: { ...providerConfig, apiKeyEnv: providerConfig.apiKeyEnv ?? defaultApiKeyEnv(name) },
    });
    entry.instance = instance;
    return instance;
  }

  function splitRef(ref: string): { providerName: string; modelId: string } {
    const separatorAt = ref.indexOf(PROVIDER_SEPARATOR);
    if (separatorAt > 0) {
      return {
        providerName: ref.slice(0, separatorAt),
        modelId: ref.slice(separatorAt + PROVIDER_SEPARATOR.length),
      };
    }

    const only = providerNames[0];
    if (providerNames.length === 1 && only !== undefined) {
      return { providerName: only, modelId: ref };
    }

    throw new AgentError(
      "model/unknown-alias",
      `Ambiguous model "${ref}". Several providers are configured (${providerNames.join(", ")}) — write it as "provider${PROVIDER_SEPARATOR}model" or define a profile in config.models.`,
      { details: { requested: ref, providers: providerNames } },
    );
  }

  return {
    providerNames: () => [...providerNames],
    profileNames: () => Object.keys(config.models),
    provider: instantiate,

    async listModels(name, fetchImpl = globalThis.fetch): Promise<CatalogModel[]> {
      const endpoint = instantiate(name).modelsEndpoint;
      if (endpoint === undefined) {
        throw new AgentError(
          "provider/request-failed",
          `Provider "${name}" does not expose a model catalogue.`,
          { details: { provider: name } },
        );
      }

      const apiKey = entries.get(name)?.apiKey ?? "";
      const response = await fetchImpl(endpoint, {
        headers: {
          ...config.providers[name]?.headers,
          ...(apiKey === "" ? {} : { Authorization: `Bearer ${apiKey}` }),
        },
      });

      if (!response.ok) {
        throw new AgentError(
          "provider/request-failed",
          `Provider "${name}" returned ${response.status} for its model catalogue.`,
          { details: { provider: name, status: response.status, endpoint } },
        );
      }

      return parseModelCatalog(await response.json());
    },

    resolve(ref?: string): ResolvedModel {
      const requested = ref ?? config.defaultModel;
      if (requested === undefined || requested === "") {
        throw new AgentError(
          "model/not-configured",
          'No model selected. Run "agent models" to see what your providers offer, then set "defaultModel" in agent.config.json or pass --model.',
          { details: { profiles: Object.keys(config.models), providers: providerNames } },
        );
      }

      const profile = config.models[requested];
      const target = profile?.model ?? requested;
      const { providerName, modelId } = splitRef(target);

      if (modelId === "") {
        throw new AgentError("model/unknown-alias", `Model reference "${target}" has no model id.`, {
          details: { requested: target },
        });
      }

      return {
        ref: requested,
        providerName,
        modelId,
        model: instantiate(providerName).languageModel(modelId),
        settings: profile === undefined ? {} : settingsFromProfile(profile),
      };
    },
  };
}
