import type { LanguageModel } from "ai";
import type { AppIdentity } from "../app";
import type { ModelProfile, ProviderConfig, ReasoningEffort } from "../config/schema";
import type { CacheOptions, CacheSupport, ProviderOptionsMap } from "./cache";
import type { ModelInfo } from "./capabilities";
import type { OAuthCredential } from "./oauth";

/**
 * AI SDK 7 accepts either a model object or a bare id string. Factories always
 * build the object, and narrowing here keeps `modelId` available to callers.
 */
export type AgentLanguageModel = Exclude<LanguageModel, string>;

/**
 * A provider factory turns one config entry into something that can hand out
 * language models. Registering a new vendor means adding a factory — nothing
 * above this file changes.
 */

export interface ProviderFactoryContext {
  /** Provider name as written in config, e.g. "openrouter". */
  name: string;
  /** Key already resolved from `apiKey` or `apiKeyEnv`; empty when unset. */
  apiKey: string;
  config: ProviderConfig;
  /**
   * For a provider that signs in instead (§5.17): a valid credential on every
   * call, refreshed under the host's lock when due. Absent when the host keeps
   * no sign-ins, which is every host running on API keys.
   */
  credential?: () => Promise<OAuthCredential>;
  /** Whose name to send where a vendor asks who is calling. */
  app?: AppIdentity;
}

export interface ProviderInstance {
  /**
   * Cache options are optional on purpose: a factory that knows nothing about
   * caching still compiles and still works. A model object is built per
   * `resolve()`, so a per-session routing key may sit on it — but never in the
   * shared client, where a concurrent session would pick up someone else's
   * (§5.12).
   */
  languageModel(modelId: string, cache?: CacheOptions): AgentLanguageModel;
  /** Endpoint used to list available models, when the vendor exposes one. */
  readonly modelsEndpoint?: string;
  /** What this vendor can do about caching. Diagnostics, never gating. */
  readonly cacheSupport?: CacheSupport;
  /**
   * Cache fields this vendor takes per request rather than per model, written
   * in its own dialect. The registry folds them into `providerOptions`.
   */
  cacheCallOptions?(cache: CacheOptions): ProviderOptionsMap | undefined;
}

export type ProviderFactory = (context: ProviderFactoryContext) => ProviderInstance;

/**
 * Factories are reached through a loader so a vendor SDK is imported only when
 * its provider is used, keeping unused SDKs out of the binary and out of
 * startup. This is why resolving a model is asynchronous.
 */
export type ProviderFactoryLoader = () => Promise<ProviderFactory>;

/** Everything needed to make one call, assembled from a profile. */
export interface ResolvedModel {
  /** Profile name when one was used, otherwise the raw reference. */
  readonly ref: string;
  readonly providerName: string;
  readonly modelId: string;
  readonly model: AgentLanguageModel;
  readonly settings: ModelCallSettings;
  /** What the capability source knows, or null when it knows nothing. */
  readonly info: ModelInfo | null;
}

export interface ModelCallSettings {
  reasoning?: ReasoningEffort;
  temperature?: number;
  topP?: number;
  maxOutputTokens?: number;
  providerOptions?: Record<string, Record<string, unknown>>;
}

export function settingsFromProfile(profile: ModelProfile): ModelCallSettings {
  const settings: ModelCallSettings = {};
  if (profile.reasoning !== undefined) settings.reasoning = profile.reasoning;
  if (profile.temperature !== undefined) settings.temperature = profile.temperature;
  if (profile.topP !== undefined) settings.topP = profile.topP;
  if (profile.maxOutputTokens !== undefined) settings.maxOutputTokens = profile.maxOutputTokens;
  if (profile.providerOptions !== undefined) settings.providerOptions = profile.providerOptions;
  return settings;
}
