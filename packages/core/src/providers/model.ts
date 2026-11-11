import type { AppIdentity } from "../app";
import { type ModelPrices, resolvePrices } from "../agent/cost";
import type { ModelPricingConfig, ProviderConfig } from "../config/schema";
import {
  type CacheDialect,
  type CacheOptions,
  type CacheTtl,
  DEFAULT_CACHE_OPTIONS,
  type RequestFields,
  withCacheKey,
} from "./cache";
import type { ModelCapabilities, ModelInfo } from "./capabilities";
import { type CatalogView, catalogView, lookupInView } from "./catalog-view";
import type { OAuthCredential } from "./oauth";
import type {
  AgentLanguageModel,
  ModelCallSettings,
  ProviderFactory,
  ProviderInstance,
} from "./types";

/**
 * A model as a value: what to call, what it costs, how large its window is,
 * and what each request sends to stay on its cache. It knows no session, so
 * one model serves any number of them.
 */
export interface Model {
  /**
   * What it was asked for by — a profile, or "provider:model" — and what a
   * resumed session asks for again. Absent for a bare SDK model.
   */
  readonly ref: string | undefined;
  readonly providerName: string;
  readonly modelId: string;
  readonly languageModel: AgentLanguageModel;
  /** A profile's settings: effort, temperature, the vendor's own options. */
  readonly settings: ModelCallSettings;
  /** What the catalog knows, through the provider's view; null when nothing. */
  readonly info: ModelInfo | null;
  /** The prices given for this model, else the catalog's. Absent is unknown, never free. */
  readonly pricing: ModelPrices | undefined;
  /** The window given for this model, else the catalog's. */
  readonly contextLimit: number | undefined;
  /** What a request keyed by `key` — a session's id, or a side mechanism's own — sends. */
  requestFields(key: string | undefined): RequestFields;
  /**
   * False when the vendor's API takes images in a user message but not in a
   * tool result; the loop then moves them. Absent: it takes them there.
   */
  readonly imagesInToolResults?: boolean;
}

export interface ModelOverrides {
  /** Defaults to "provider:model". */
  ref?: string;
  settings?: ModelCallSettings;
  /** Wins over the catalog's, whole: a price written by hand states this user's bill. */
  pricing?: ModelPricingConfig;
  contextLimit?: number;
}

/** Something that hands out models. Any object of this shape is a provider. */
export interface Provider {
  /** What it is called in "name:model" references and in sessions. */
  readonly name: string;
  model(modelId: string, overrides?: ModelOverrides): Model;
}

export function isModel(value: Model | AgentLanguageModel): value is Model {
  return "languageModel" in value;
}

/** A bare SDK model as a `Model`: its own ids, no catalog, no cache fields. */
export function toModel(value: Model | AgentLanguageModel): Model {
  if (isModel(value)) return value;
  return {
    ref: undefined,
    providerName: value.provider,
    modelId: value.modelId,
    languageModel: value,
    settings: {},
    info: null,
    pricing: undefined,
    contextLimit: undefined,
    requestFields: () => ({}),
  };
}

export interface ProviderSetup {
  name: string;
  /** Which catalog table this provider reads, and what its backend serves differently. */
  view: CatalogView;
  capabilities?: ModelCapabilities | undefined;
  /** Without a key: each request adds its own. */
  cache: CacheOptions;
}

/** A factory's instance as a `Provider`: the one place a `Model` is put together. */
export function providerFrom(instance: ProviderInstance, setup: ProviderSetup): Provider {
  return {
    name: setup.name,
    model(modelId, overrides = {}) {
      const languageModel = instance.languageModel(modelId);
      const info =
        setup.capabilities === undefined ? null : lookupInView(setup.capabilities, setup.view, modelId);
      return {
        ref: overrides.ref ?? `${setup.name}:${modelId}`,
        providerName: setup.name,
        modelId,
        languageModel,
        settings: overrides.settings ?? {},
        info,
        pricing: resolvePrices(info, overrides.pricing),
        contextLimit: overrides.contextLimit ?? info?.contextLimit,
        requestFields: (key) => instance.requestFields?.(withCacheKey(setup.cache, key)) ?? {},
        ...(instance.imagesInToolResults === undefined ? {} : { imagesInToolResults: instance.imagesInToolResults }),
      };
    },
  };
}

/** What every built-in provider takes besides its credentials. */
export interface ProviderOptions {
  /** What it is called in "name:model" references and in sessions. Defaults to its type. */
  name?: string;
  baseURL?: string;
  headers?: Record<string, string>;
  /** Passed to the vendor's SDK as it is. */
  options?: Record<string, unknown>;
  /** Where windows and prices come from; without it they are unknown. */
  capabilities?: ModelCapabilities;
  /** On, for an hour, unless said otherwise. */
  cache?: { enabled?: boolean; ttl?: CacheTtl; dialect?: CacheDialect };
  /** Whose name a vendor is told is calling. */
  app?: AppIdentity;
}

/** A built-in factory turned into a provider from code, with no config file. */
export function providerFromFactory(
  factory: ProviderFactory,
  type: string,
  options: ProviderOptions & {
    apiKey?: string;
    credential?: () => Promise<OAuthCredential>;
  },
): Provider {
  const name = options.name ?? type;
  const config: ProviderConfig = {
    type,
    headers: options.headers ?? {},
    options: options.options ?? {},
    ...(options.baseURL === undefined ? {} : { baseURL: options.baseURL }),
    ...(options.cache === undefined ? {} : { cache: options.cache }),
  };
  const instance = factory({
    name,
    apiKey: options.apiKey ?? "",
    config,
    ...(options.app === undefined ? {} : { app: options.app }),
    ...(options.credential === undefined ? {} : { credential: options.credential }),
  });
  return providerFrom(instance, {
    name,
    view: catalogView(name, type),
    capabilities: options.capabilities,
    cache: {
      enabled: options.cache?.enabled ?? DEFAULT_CACHE_OPTIONS.enabled,
      ttl: options.cache?.ttl ?? DEFAULT_CACHE_OPTIONS.ttl,
      ...(options.cache?.dialect === undefined ? {} : { dialect: options.cache.dialect }),
    },
  });
}

/** An AI SDK provider (`createMistral(...)`, `createAnthropic(...)`) as a `Provider`. */
export function fromAiSdk(
  name: string,
  sdk: { languageModel(modelId: string): AgentLanguageModel },
  options: {
    capabilities?: ModelCapabilities;
    table?: string;
    /** False for an SDK that sends a tool result as text only, such as one built on Chat Completions. */
    imagesInToolResults?: boolean;
  } = {},
): Provider {
  return providerFrom(
    {
      languageModel: (modelId) => sdk.languageModel(modelId),
      ...(options.imagesInToolResults === undefined ? {} : { imagesInToolResults: options.imagesInToolResults }),
    },
    {
      name,
      view: { table: options.table ?? name },
      capabilities: options.capabilities,
      cache: DEFAULT_CACHE_OPTIONS,
    },
  );
}
