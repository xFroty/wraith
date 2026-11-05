import { WRAITH, type AppIdentity } from "../app";
import { type Config, defaultApiKeyEnv, INHERIT_MODEL, type ReasoningEffort } from "../config/schema";
import { AgentError } from "../errors";
import { cacheOptionsFor, mergeProviderOptions } from "./cache";
import { type ModelCapabilities, permissiveCapabilities } from "./capabilities";
import { catalogView, lookupInView } from "./catalog-view";
import { type CatalogModel, parseModelCatalog } from "./catalog";
import { builtinProviderFactories } from "./factories/index";
import {
  type CredentialStore,
  credentialSource,
  type OAuthCredential,
  type OAuthMethod,
  type OAuthMethodLoader,
} from "./oauth";
import { builtinOAuthMethods } from "./oauth/methods";
import {
  type ProviderFactoryLoader,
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
  /**
   * Looks up a key in the environment, where it wins over the config's key.
   * Left out, the registry reads no environment at all.
   */
  env?: (variable: string) => string | undefined;
  /** Extra loaders, merged over the built-ins. Lets a host add vendors. */
  factories?: Record<string, ProviderFactoryLoader>;
  /** Where capability data comes from. Permissive by default. */
  capabilities?: ModelCapabilities;
  /** Whose command and directory error messages name. Only branding. */
  app?: AppIdentity;
  /**
   * Where sign-ins live, for provider types that sign in instead of taking a
   * key. A host running on API keys leaves this out and nothing changes.
   */
  credentials?: CredentialStore;
  /** Extra sign-in methods, merged over the built-ins, keyed by provider type. */
  oauthMethods?: Record<string, OAuthMethodLoader>;
}

export interface ResolveOptions {
  /**
   * Session id, used as the provider's routing hint: every request of one
   * conversation lands on the machine holding its cached prefix.
   */
  cacheKey?: string;
  /**
   * The effort for this model, over whatever the profile says.
   * `provider-default` clears it.
   */
  reasoning?: ReasoningEffort;
}

/**
 * Which of the two sources supplied a provider's key — never the key.
 *
 * The order lives only in `createProviderRegistry`; anything that reports it
 * asks `keyOrigin`. A second copy of the order would let `key list` disagree
 * with the run.
 */
export type ProviderKeyOrigin =
  | { source: "env"; variable: string }
  | { source: "config" }
  | { source: "none"; variable: string }
  /** Takes no key at all: the provider type signs in. */
  | { source: "sign-in" };

export interface ProviderRegistry {
  providerNames(): string[];
  profileNames(): string[];
  provider(name: string): Promise<ProviderInstance>;
  resolve(ref?: string, options?: ResolveOptions): Promise<ResolvedModel>;
  /** Asks the provider which models it currently offers. Never cached here. */
  listModels(name: string, fetchImpl?: typeof globalThis.fetch): Promise<CatalogModel[]>;
  /** Where this provider's key came from, for `key list` and `doctor`. */
  keyOrigin(name: string): ProviderKeyOrigin;
  /** How this provider signs in, or undefined when it takes a key. */
  oauthMethod(name: string): Promise<OAuthMethod | undefined>;
}

interface ProviderEntry {
  apiKey: string;
  origin: ProviderKeyOrigin;
  instance: ProviderInstance | null;
}

export interface AuxiliaryModelOptions {
  /** What config says: a profile, a "provider:model", or `INHERIT_MODEL`. */
  ref: string;
  /** What inheriting means here — the reference the run itself resolved. */
  inheritFrom: string;
  /** Routing hint. Side mechanisms get their own, so their prefix stays apart. */
  cacheKey?: string;
}

/**
 * The model for a mechanism that runs beside the conversation, such as
 * compaction or the approval classifier. Each one resolves it through this
 * function: resolving it by hand can leave the config knob with no effect.
 */
export async function resolveAuxiliaryModel(
  registry: ProviderRegistry,
  options: AuxiliaryModelOptions,
): Promise<ResolvedModel> {
  const ref = options.ref === INHERIT_MODEL ? options.inheritFrom : options.ref;
  return registry.resolve(ref, options.cacheKey === undefined ? {} : { cacheKey: options.cacheKey });
}

export function createProviderRegistry(
  config: Config,
  options: ProviderRegistryOptions = {},
): ProviderRegistry {
  const loaders = { ...builtinProviderFactories, ...options.factories };
  const oauthLoaders = { ...builtinOAuthMethods, ...options.oauthMethods };
  const capabilities = options.capabilities ?? permissiveCapabilities;
  const app = options.app ?? WRAITH;
  const providerNames = Object.keys(config.providers);
  const entries = new Map<string, ProviderEntry>();

  /**
   * Environment first, then the config's key. With the config first,
   * `KEY=… wraith run` would be silently ignored whenever the config holds a
   * key. A host that passes no `env` keeps the config key; that is the
   * multi-tenant case.
   */
  for (const [name, providerConfig] of Object.entries(config.providers)) {
    if (oauthLoaders[providerConfig.type] !== undefined) {
      entries.set(name, { apiKey: "", origin: { source: "sign-in" }, instance: null });
      continue;
    }

    const variable = providerConfig.apiKeyEnv ?? defaultApiKeyEnv(name);
    const fromEnv = options.env?.(variable);
    const fromConfig = providerConfig.apiKey;

    const [apiKey, origin]: [string, ProviderKeyOrigin] =
      fromEnv !== undefined && fromEnv !== ""
        ? [fromEnv, { source: "env", variable }]
        : fromConfig !== undefined && fromConfig !== ""
          ? [fromConfig, { source: "config" }]
          : ["", { source: "none", variable }];

    entries.set(name, { apiKey, origin, instance: null });
  }

  /** Built lazily: a misconfigured provider must not break an unrelated one. */
  async function instantiate(name: string): Promise<ProviderInstance> {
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

    const loader = loaders[providerConfig.type];
    if (loader === undefined) {
      throw new AgentError(
        "provider/unknown",
        `Provider "${name}" has unknown type "${providerConfig.type}". Available types: ${Object.keys(loaders).join(", ")}.`,
        { details: { provider: name, type: providerConfig.type, available: Object.keys(loaders) } },
      );
    }

    let factory: Awaited<ReturnType<ProviderFactoryLoader>>;
    try {
      factory = await loader();
    } catch (cause) {
      throw new AgentError(
        "provider/load-failed",
        `Could not load the "${providerConfig.type}" provider. Its SDK package may not be installed.`,
        { cause, details: { provider: name, type: providerConfig.type } },
      );
    }

    const credential = await signInFor(name, providerConfig.type);
    const instance = factory({
      name,
      apiKey: entry.apiKey,
      config: { ...providerConfig, apiKeyEnv: providerConfig.apiKeyEnv ?? defaultApiKeyEnv(name) },
      app,
      ...(credential === undefined ? {} : { credential }),
    });
    entry.instance = instance;
    return instance;
  }

  async function loadOAuthMethod(name: string, type: string): Promise<OAuthMethod | undefined> {
    const loader = oauthLoaders[type];
    if (loader === undefined) return undefined;
    try {
      return await loader(app);
    } catch (cause) {
      throw new AgentError(
        "provider/load-failed",
        `Could not load how the "${type}" provider signs in.`,
        { cause, details: { provider: name, type } },
      );
    }
  }

  /** The store and the method folded into one function, so a factory sees neither. */
  async function signInFor(
    name: string,
    type: string,
  ): Promise<(() => Promise<OAuthCredential>) | undefined> {
    if (options.credentials === undefined) return undefined;
    const method = await loadOAuthMethod(name, type);
    return method === undefined ? undefined : credentialSource(options.credentials, name, method);
  }

  function splitRef(ref: string): { providerName: string; modelId: string } {
    const separatorAt = ref.indexOf(PROVIDER_SEPARATOR);
    const prefix = separatorAt > 0 ? ref.slice(0, separatorAt) : undefined;
    // `vendor/model:free` is a model id with the separator in it. A prefix
    // without a slash stays a provider, so one since removed is still an error.
    if (prefix !== undefined && (!prefix.includes("/") || providerNames.includes(prefix))) {
      return {
        providerName: prefix,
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

    keyOrigin(name: string): ProviderKeyOrigin {
      return (
        entries.get(name)?.origin ?? {
          source: "none",
          variable: config.providers[name]?.apiKeyEnv ?? defaultApiKeyEnv(name),
        }
      );
    },

    async oauthMethod(name: string): Promise<OAuthMethod | undefined> {
      const providerConfig = config.providers[name];
      if (providerConfig === undefined) {
        throw new AgentError(
          "provider/unknown",
          `Unknown provider "${name}". Configured: ${providerNames.join(", ") || "(none)"}.`,
          { details: { requested: name, configured: providerNames } },
        );
      }
      return loadOAuthMethod(name, providerConfig.type);
    },

    async listModels(name, fetchImpl = globalThis.fetch): Promise<CatalogModel[]> {
      const endpoint = (await instantiate(name)).modelsEndpoint;
      if (endpoint === undefined) {
        throw new AgentError(
          "provider/request-failed",
          `Provider "${name}" does not expose a model catalogue.`,
          { details: { provider: name } },
        );
      }

      const apiKey = entries.get(name)?.apiKey ?? "";

      let response: Response;
      try {
        response = await fetchImpl(endpoint, {
          headers: {
            ...config.providers[name]?.headers,
            ...(apiKey === "" ? {} : { Authorization: `Bearer ${apiKey}` }),
          },
        });
      } catch (cause) {
        // A local runtime that is not running is the common case here, so the
        // message names the endpoint rather than surfacing a socket error.
        throw new AgentError(
          "provider/request-failed",
          `Could not reach "${name}" at ${endpoint}. Is it running and reachable?`,
          { cause, details: { provider: name, endpoint } },
        );
      }

      if (!response.ok) {
        throw new AgentError(
          "provider/request-failed",
          `Provider "${name}" returned ${response.status} for its model catalogue.`,
          { details: { provider: name, status: response.status, endpoint } },
        );
      }

      return parseModelCatalog(await response.json());
    },

    async resolve(ref?: string, options: ResolveOptions = {}): Promise<ResolvedModel> {
      const requested = ref ?? config.defaultModel;
      if (requested === undefined || requested === "") {
        // What is wrong, and nothing about how to fix it: the commands are the
        // host's, and it adds them from `details`.
        throw new AgentError(
          "model/not-configured",
          "No model selected, and the configuration names no default.",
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

      const provider = await instantiate(providerName);
      const cache = cacheOptionsFor(config, providerName, options.cacheKey);
      const settings = profile === undefined ? {} : settingsFromProfile(profile);
      if (options.reasoning === "provider-default") delete settings.reasoning;
      else if (options.reasoning !== undefined) settings.reasoning = options.reasoning;

      // Two ways to the same request body: at model build, or per call.
      // A factory implements whichever it has; the core names neither field.
      const derived = provider.cacheCallOptions?.(cache);
      const providerOptions = mergeProviderOptions(derived, settings.providerOptions);
      if (providerOptions !== undefined) settings.providerOptions = providerOptions;

      return {
        ref: requested,
        providerName,
        modelId,
        model: provider.languageModel(modelId, cache),
        settings,
        info: lookupInView(
          capabilities,
          catalogView(providerName, config.providers[providerName]?.type),
          modelId,
        ),
      };
    },
  };
}
