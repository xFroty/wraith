import type { LanguageModel } from "ai";
import type { ModelProfile, ProviderConfig, ReasoningEffort } from "../config/schema";
import type { ModelInfo } from "./capabilities";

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
}

export interface ProviderInstance {
  languageModel(modelId: string): AgentLanguageModel;
  /** Endpoint used to list available models, when the vendor exposes one. */
  readonly modelsEndpoint?: string;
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
