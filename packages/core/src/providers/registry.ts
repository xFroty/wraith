import { WRAITH, type AppIdentity } from "../app";
import { type Config, defaultApiKeyEnv, INHERIT_MODEL, type ReasoningEffort } from "../config/schema";
import { AgentError } from "../errors";
import { bundledTableLoaders } from "../snapshot/table";
import { cacheOptionsFor } from "./cache";
import type { ModelCapabilities } from "./capabilities";
import { type CatalogModel, parseModelCatalog } from "./catalog";
import { catalogView } from "./catalog-view";
import { builtinProviderFactories } from "./factories/index";
import { type Model, type Provider, providerFrom } from "./model";
import type { SignIn } from "../sign-in/attempt";
import {
  type CredentialStore,
  credentialSource,
  type OAuthCredential,
  type OAuthMethod,
  type OAuthMethodLoader,
  startProviderSignIn,
} from "./oauth";
import { builtinOAuthMethods } from "./oauth/methods";
import {
  type ModelCallSettings,
  type ProviderFactoryLoader,
  type ProviderInstance,
  settingsFromProfile,
} from "./types";

/**
 * Turns a model reference into a model.
 *
 * A reference is one of, in this order:
 *   1. a profile name from config.models  ("default", "cheap", "reviewer")
 *   2. "provider:model"                   ("openrouter:anthropic/claude-opus-5")
 *   3. a bare model id, when exactly one provider is registered
 *
 * Profiles exist only in a registry made from config. The separator is ":" to
 * match AI SDK's own registry convention; model ids keep their slashes, so
 * splitting on the first colon is unambiguous.
 */

export const PROVIDER_SEPARATOR = ":";

export interface ResolveOptions {
  /**
   * The effort for this model, over whatever the profile says.
   * `provider-default` clears it.
   */
  reasoning?: ReasoningEffort;
}

/**
 * A provider, or what makes one on first use. The second is how a registry
 * made from config keeps a vendor's SDK unloaded until somebody asks for it.
 */
export type ProviderEntry = Provider | (() => Promise<Provider>);

/** A model a registry resolved, which always knows the reference it was asked by. */
export type RegistryModel = Model & { readonly ref: string };

export interface ProviderRegistry {
  providerNames(): string[];
  /** Throws `provider/unknown` for a name it does not hold. */
  provider(name: string): Promise<Provider>;
  resolve(ref: string, options?: ResolveOptions): Promise<RegistryModel>;
}

/** Providers by name, made in code: `createProviderRegistry({ openrouter: openrouter({ apiKey }) })`. */
export function createProviderRegistry(entries: Readonly<Record<string, ProviderEntry>>): ProviderRegistry {
  const names = Object.keys(entries);
  const made = new Map(
    Object.entries(entries).map(([name, entry]) => [
      name,
      typeof entry === "function" ? once(entry) : async () => entry,
    ]),
  );

  const provider = async (name: string): Promise<Provider> => {
    const make = made.get(name);
    if (make === undefined) throw unknownProvider(name, names);
    return make();
  };

  return {
    providerNames: () => [...names],
    provider,
    async resolve(ref, options = {}) {
      const { providerName, modelId } = splitRef(ref, names);
      const model = (await provider(providerName)).model(modelId, {
        ref,
        settings: withReasoning({}, options.reasoning),
      });
      // What the session records is what a resume asks this registry for: the
      // key, not the provider's own name, and the ref even if a provider drops it.
      return { ...model, ref, providerName };
    },
  };
}

export interface RegistryFromConfigOptions {
  /**
   * Looks up a key in the environment, where it wins over the config's key.
   * Left out, the registry reads no environment at all.
   */
  env?: (variable: string) => string | undefined;
  /** Extra loaders, merged over the built-ins and keyed by provider type. Lets a host add vendors. */
  factories?: Record<string, ProviderFactoryLoader>;
  /**
   * Where windows and prices come from. Left out, each built-in type reads the
   * table bundled with the package, as its constructor does; a type with no
   * table, such as openai-compatible, knows neither.
   */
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

/**
 * Which of the two sources supplied a provider's key — never the key.
 *
 * The order lives only in `registryFromConfig`; anything that reports it asks
 * `keyOrigin`. A second copy of the order would let `key list` disagree with
 * the run.
 */
export type ProviderKeyOrigin =
  | { source: "env"; variable: string }
  | { source: "config" }
  | { source: "none"; variable: string }
  /** Takes no key at all: the provider type signs in. */
  | { source: "sign-in" };

export interface ConfiguredRegistry extends ProviderRegistry {
  profileNames(): string[];
  /** Absent `ref` means the configured default. */
  resolve(ref?: string, options?: ResolveOptions): Promise<RegistryModel>;
  /** Asks the provider which models it currently offers. Never cached here. */
  listModels(name: string, fetchImpl?: typeof globalThis.fetch): Promise<CatalogModel[]>;
  /** Where this provider's key came from, for `key list` and `doctor`. */
  keyOrigin(name: string): ProviderKeyOrigin;
  /** How this provider signs in, or undefined when it takes a key. */
  oauthMethod(name: string): Promise<OAuthMethod | undefined>;
  /**
   * Starts a browser sign-in for a provider that signs in, into `credentials`.
   * Opening `url` is the host's; `done` settles once the sign-in is stored.
   */
  signIn(name: string): Promise<SignIn<void>>;
  /**
   * True when this provider signs in and nothing is kept under its name yet.
   * False for one that takes a key, and for an expired sign-in, which is refreshed.
   */
  needsSignIn(name: string): Promise<boolean>;
}

export interface AuxiliaryModelOptions {
  /** What config says: a profile, a "provider:model", or `INHERIT_MODEL`. */
  ref: string;
  /** What inheriting means here — the reference the run itself resolved. */
  inheritFrom: string;
}

/**
 * The model for a mechanism that runs beside the conversation, such as
 * compaction or the approval classifier. Each one resolves it through this
 * function: resolving it by hand can leave the config knob with no effect.
 */
export async function resolveAuxiliaryModel(
  registry: ProviderRegistry,
  options: AuxiliaryModelOptions,
): Promise<RegistryModel> {
  return registry.resolve(options.ref === INHERIT_MODEL ? options.inheritFrom : options.ref);
}

interface Built {
  provider: Provider;
  instance: ProviderInstance;
}

/**
 * A registry over a config's providers. Making it loads nothing: a vendor's
 * SDK is imported when that provider is first resolved, so one that nobody
 * asks for this run never loads, and a misconfigured one cannot break another.
 */
export function registryFromConfig(
  config: Config,
  options: RegistryFromConfigOptions = {},
): ConfiguredRegistry {
  const loaders = { ...builtinProviderFactories, ...options.factories };
  const oauthLoaders = { ...builtinOAuthMethods, ...options.oauthMethods };
  const app = options.app ?? WRAITH;
  const providerNames = Object.keys(config.providers);
  const keys = new Map<string, { apiKey: string; origin: ProviderKeyOrigin }>();
  const built: Record<string, () => Promise<Built>> = {};

  /**
   * Environment first, then the config's key. With the config first,
   * `KEY=… wraith run` would be silently ignored whenever the config holds a
   * key. A host that passes no `env` keeps the config key; that is the
   * multi-tenant case.
   */
  for (const [name, providerConfig] of Object.entries(config.providers)) {
    if (oauthLoaders[providerConfig.type] !== undefined) {
      keys.set(name, { apiKey: "", origin: { source: "sign-in" } });
    } else {
      const variable = providerConfig.apiKeyEnv ?? defaultApiKeyEnv(name);
      const fromEnv = options.env?.(variable);
      const fromConfig = providerConfig.apiKey;
      keys.set(
        name,
        fromEnv !== undefined && fromEnv !== ""
          ? { apiKey: fromEnv, origin: { source: "env", variable } }
          : fromConfig !== undefined && fromConfig !== ""
            ? { apiKey: fromConfig, origin: { source: "config" } }
            : { apiKey: "", origin: { source: "none", variable } },
      );
    }
    built[name] = once(() => build(name));
  }

  async function build(name: string): Promise<Built> {
    const providerConfig = config.providers[name];
    if (providerConfig === undefined) throw unknownProvider(name, providerNames);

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
      apiKey: keys.get(name)?.apiKey ?? "",
      config: { ...providerConfig, apiKeyEnv: providerConfig.apiKeyEnv ?? defaultApiKeyEnv(name) },
      app,
      ...(credential === undefined ? {} : { credential }),
    });
    const capabilities = options.capabilities ?? (await bundledTableLoaders[providerConfig.type]?.());
    const provider = providerFrom(instance, {
      name,
      view: catalogView(name, providerConfig.type),
      capabilities,
      cache: cacheOptionsFor(config, name),
    });
    return { provider, instance };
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

  const builtFor = (name: string): Promise<Built> => {
    const entry = built[name];
    return entry === undefined ? Promise.reject(unknownProvider(name, providerNames)) : entry();
  };

  const registry = createProviderRegistry(
    Object.fromEntries(providerNames.map((name) => [name, async () => (await builtFor(name)).provider])),
  );

  return {
    providerNames: () => [...providerNames],
    profileNames: () => Object.keys(config.models),
    provider: registry.provider,

    keyOrigin(name: string): ProviderKeyOrigin {
      return (
        keys.get(name)?.origin ?? {
          source: "none",
          variable: config.providers[name]?.apiKeyEnv ?? defaultApiKeyEnv(name),
        }
      );
    },

    async oauthMethod(name: string): Promise<OAuthMethod | undefined> {
      const providerConfig = config.providers[name];
      if (providerConfig === undefined) throw unknownProvider(name, providerNames);
      return loadOAuthMethod(name, providerConfig.type);
    },

    async signIn(name: string): Promise<SignIn<void>> {
      const providerConfig = config.providers[name];
      if (providerConfig === undefined) throw unknownProvider(name, providerNames);
      const method = await loadOAuthMethod(name, providerConfig.type);
      if (method === undefined) {
        throw new AgentError("config/invalid", `Provider "${name}" takes an API key, not a sign-in.`, {
          details: { provider: name },
        });
      }
      if (options.credentials === undefined) {
        throw new AgentError("config/not-signed-in", "There is nowhere to keep a sign-in: give the registry a credential store.", {
          details: { provider: name },
        });
      }
      return startProviderSignIn(name, method, options.credentials, app.name);
    },

    async needsSignIn(name: string): Promise<boolean> {
      const providerConfig = config.providers[name];
      if (providerConfig === undefined) throw unknownProvider(name, providerNames);
      // The loader, not the method: knowing that it signs in needs nothing loaded.
      if (oauthLoaders[providerConfig.type] === undefined) return false;
      if (options.credentials === undefined) return true;
      return (await options.credentials.read(name)) === undefined;
    },

    async listModels(name, fetchImpl = globalThis.fetch): Promise<CatalogModel[]> {
      const endpoint = (await builtFor(name)).instance.modelsEndpoint;
      if (endpoint === undefined) {
        throw new AgentError(
          "provider/request-failed",
          `Provider "${name}" does not expose a model catalogue.`,
          { details: { provider: name } },
        );
      }

      const apiKey = keys.get(name)?.apiKey ?? "";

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

    async resolve(ref?: string, resolveOptions: ResolveOptions = {}): Promise<RegistryModel> {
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
      const { providerName, modelId } = splitRef(profile?.model ?? requested, providerNames);
      const settings = profile === undefined ? {} : settingsFromProfile(profile);

      const model = (await registry.provider(providerName)).model(modelId, {
        ref: requested,
        settings: withReasoning(settings, resolveOptions.reasoning),
        // A price written by hand states this user's bill; the catalog's is the public one.
        ...(profile?.pricing === undefined ? {} : { pricing: profile.pricing }),
        // A window written by hand is this backend's; the catalog may not know the model at all.
        ...(profile?.contextLimit === undefined ? {} : { contextLimit: profile.contextLimit }),
      });
      return { ...model, ref: requested };
    },
  };
}

/**
 * Builds once and hands every later caller the same promise, so two resolves
 * at once share one build. A failed build is forgotten and tried again.
 */
function once<T>(build: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () => {
    pending ??= build().catch((error: unknown) => {
      pending = undefined;
      throw error;
    });
    return pending;
  };
}

function withReasoning(settings: ModelCallSettings, reasoning: ReasoningEffort | undefined): ModelCallSettings {
  const next = { ...settings };
  if (reasoning === "provider-default") delete next.reasoning;
  else if (reasoning !== undefined) next.reasoning = reasoning;
  return next;
}

function unknownProvider(name: string, names: readonly string[]): AgentError {
  return new AgentError(
    "provider/unknown",
    `Unknown provider "${name}". Configured: ${names.join(", ") || "(none)"}.`,
    { details: { requested: name, configured: [...names] } },
  );
}

function splitRef(ref: string, names: readonly string[]): { providerName: string; modelId: string } {
  const separatorAt = ref.indexOf(PROVIDER_SEPARATOR);
  const prefix = separatorAt > 0 ? ref.slice(0, separatorAt) : undefined;

  let split: { providerName: string; modelId: string } | undefined;
  // `vendor/model:free` is a model id with the separator in it. A prefix
  // without a slash stays a provider, so one since removed is still an error.
  if (prefix !== undefined && (!prefix.includes("/") || names.includes(prefix))) {
    split = { providerName: prefix, modelId: ref.slice(separatorAt + PROVIDER_SEPARATOR.length) };
  } else if (names.length === 1 && names[0] !== undefined) {
    split = { providerName: names[0], modelId: ref };
  }

  if (split === undefined) {
    throw new AgentError(
      "model/unknown-alias",
      `Ambiguous model "${ref}". Several providers are configured (${names.join(", ")}) — write it as "provider${PROVIDER_SEPARATOR}model" or define a profile in config.models.`,
      { details: { requested: ref, providers: [...names] } },
    );
  }
  if (split.modelId === "") {
    throw new AgentError("model/unknown-alias", `Model reference "${ref}" has no model id.`, {
      details: { requested: ref },
    });
  }
  return split;
}
