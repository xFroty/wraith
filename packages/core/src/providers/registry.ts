import { WRAITH, type AppIdentity } from "../app";
import { type Config, defaultApiKeyEnv, INHERIT_MODEL, type ReasoningEffort } from "../config/schema";
import { AgentError } from "../errors";
import { cacheOptionsFor, mergeProviderOptions } from "./cache";
import { type ModelCapabilities, permissiveCapabilities } from "./capabilities";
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
  /** Extra loaders, merged over the built-ins. Lets a host add vendors. */
  factories?: Record<string, ProviderFactoryLoader>;
  /** Where capability data comes from. Permissive by default (see M4). */
  capabilities?: ModelCapabilities;
  /**
   * Whose command and directory the error messages should name (§5.15). Only
   * branding: telling somebody to edit `.wraith/config.json` when their product
   * writes `.forge/config.json` sends them to a file that does not exist.
   */
  app?: AppIdentity;
  /**
   * Where sign-ins live, for provider types that sign in instead of taking a
   * key (§5.17). A host running on API keys leaves this out and nothing changes.
   */
  credentials?: CredentialStore;
  /** Extra sign-in methods, merged over the built-ins, keyed by provider type. */
  oauthMethods?: Record<string, OAuthMethodLoader>;
}

export interface ResolveOptions {
  /**
   * Session id. Becomes the provider's routing hint, so every request of one
   * conversation lands on the machine already holding its cached prefix. The
   * host passes it here because this is the one place where the model and the
   * session are known at the same time (§5.12).
   */
  cacheKey?: string;
  /**
   * The effort for this model, over whatever the profile says (§5.9.1). Here
   * because this is the one place that composes a profile's settings, and a
   * bare `provider:model` has none to override. `provider-default` clears it.
   */
  reasoning?: ReasoningEffort;
}

/**
 * Which of the two sources supplied a provider's key — never the key.
 *
 * The order lives in exactly one place (`createProviderRegistry` below), so
 * anything that wants to report it asks here instead of walking the same
 * sources again. Two places deciding what beats what is how a `key list` starts
 * disagreeing with the run it is supposed to explain.
 */
export type ProviderKeyOrigin =
  | { source: "env"; variable: string }
  | { source: "config" }
  | { source: "none"; variable: string }
  /** Takes no key at all: the provider type signs in (§5.17). */
  | { source: "sign-in" };

export interface ProviderRegistry {
  providerNames(): string[];
  profileNames(): string[];
  provider(name: string): Promise<ProviderInstance>;
  resolve(ref?: string, options?: ResolveOptions): Promise<ResolvedModel>;
  /** Asks the provider which models it currently offers. Never cached here. */
  listModels(name: string, fetchImpl?: typeof globalThis.fetch): Promise<CatalogModel[]>;
  /** Where this provider's key came from, for `key list` and `doctor` (§5.14). */
  keyOrigin(name: string): ProviderKeyOrigin;
  /** How this provider signs in, or undefined when it takes a key (§5.17). */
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
 * The model for a mechanism that runs beside the conversation — compaction, the
 * approval classifier, a future summariser.
 *
 * One function for all of them because the alternative has already happened
 * once: `compaction.model` existed in the schema, showed up in `config show`,
 * and was read by nothing — the compactor silently used the run's model, and
 * setting the knob changed nothing at all. A second mechanism resolving its own
 * model by hand is a second chance to build that same dead knob.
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
  resolveEnv: (variable: string) => string | undefined,
  options: ProviderRegistryOptions = {},
): ProviderRegistry {
  const loaders = { ...builtinProviderFactories, ...options.factories };
  const oauthLoaders = { ...builtinOAuthMethods, ...options.oauthMethods };
  const capabilities = options.capabilities ?? permissiveCapabilities;
  const app = options.app ?? WRAITH;
  const providerNames = Object.keys(config.providers);
  const entries = new Map<string, ProviderEntry>();

  /**
   * Environment first, then whatever the config carries (§5.14).
   *
   * Until M6 this was the other way round, which meant `KEY=… wraith run` was
   * silently ignored whenever a key sat in a config file — the one form every
   * CI and container reaches for. A host with no environment to read passes
   * `() => undefined` and keeps the config key; that is the multi-tenant case,
   * and it is why the inline key stays in the order instead of being removed.
   */
  for (const [name, providerConfig] of Object.entries(config.providers)) {
    if (oauthLoaders[providerConfig.type] !== undefined) {
      entries.set(name, { apiKey: "", origin: { source: "sign-in" }, instance: null });
      continue;
    }

    const variable = providerConfig.apiKeyEnv ?? defaultApiKeyEnv(name);
    const fromEnv = resolveEnv(variable);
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
    return method === undefined ? undefined : credentialSource(options.credentials, name, method, { app });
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
        // `--user`, or the default lands in one project's layer and every other
        // directory is still without a model (§5.9.1).
        const provider = providerNames[0] ?? "<provider>";
        const example = `${provider}${PROVIDER_SEPARATOR}<model>`;
        throw new AgentError(
          "model/not-configured",
          `No model selected. Pass --model ${example}, or keep one for every project: "${app.name} config set --user defaultModel ${example}". "${app.name} chat" opens a list to pick from, and "${app.name} models remote ${provider}" prints what that provider offers.`,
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

      // Two ways to the same request body: what the vendor takes when the model
      // is built, and what it takes per call. A factory implements whichever it
      // has; the core names neither field (§5.12).
      const derived = provider.cacheCallOptions?.(cache);
      const providerOptions = mergeProviderOptions(derived, settings.providerOptions);
      if (providerOptions !== undefined) settings.providerOptions = providerOptions;

      return {
        ref: requested,
        providerName,
        modelId,
        model: provider.languageModel(modelId, cache),
        settings,
        info: capabilities.lookup(providerName, modelId),
      };
    },
  };
}
