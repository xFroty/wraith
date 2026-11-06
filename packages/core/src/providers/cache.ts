import type { Config } from "../config/schema";

/**
 * Prompt caching, as far as the core is concerned.
 *
 * The core carries an intent: cache this conversation, keep it warm this long,
 * and the session it belongs to. It never carries a vendor field name; the
 * factory translates the intent into those.
 *
 * Every step resends the whole history, so without caching each turn pays
 * again for the same prefix.
 */

export type CacheTtl = "5m" | "1h" | "24h";

/**
 * Whether an endpoint understands OpenAI's prompt-cache fields. Only the
 * openai-compatible factory reads it, because only there is the vendor unknown.
 */
export type CacheDialect = "openai" | "none";

export interface CacheOptions {
  enabled: boolean;
  ttl: CacheTtl;
  /** Routing hint, one per session: same key, same machine, warm cache. */
  key?: string;
  dialect?: CacheDialect;
}

/** What a vendor can do about caching — for diagnostics, never for gating. */
export type CacheSupport = "automatic" | "signal" | "breakpoints" | "unknown";

/**
 * On by default, and an hour by default: between two steps of a run stands a
 * human approving a tool call, and five minutes of that is a cache that
 * expired for full price.
 */
export const DEFAULT_CACHE_OPTIONS: CacheOptions = { enabled: true, ttl: "1h" };

/** Global settings, overridden by whatever the provider entry says. */
export function cacheOptionsFor(
  config: Config,
  providerName: string,
  key?: string,
): CacheOptions {
  const global = config.cache;
  const local = config.providers[providerName]?.cache;

  const options: CacheOptions = {
    enabled: local?.enabled ?? global.enabled,
    ttl: local?.ttl ?? global.ttl,
  };

  if (local?.dialect !== undefined) options.dialect = local.dialect;
  return withCacheKey(options, key);
}

/**
 * A key longer than a provider accepts is left out: the provider rejects or
 * truncates it, and either way two sessions can collide.
 */
export function withCacheKey(cache: CacheOptions, key: string | undefined): CacheOptions {
  return key !== undefined && key !== "" && key.length <= 256 ? { ...cache, key } : cache;
}

export type ProviderOptionsMap = Record<string, Record<string, unknown>>;

/**
 * What one request carries to stay on its cache. Sent per call, never kept on
 * the model, so one model object serves every session.
 */
export interface RequestFields {
  providerOptions?: ProviderOptionsMap;
  headers?: Record<string, string>;
}

/** A call's settings with its cache fields folded in; the profile's own win. */
export function withRequestFields<T extends { providerOptions?: ProviderOptionsMap }>(
  settings: T,
  fields: RequestFields,
): T & { headers?: Record<string, string> } {
  const providerOptions = mergeProviderOptions(fields.providerOptions, settings.providerOptions);
  return {
    ...settings,
    ...(providerOptions === undefined ? {} : { providerOptions }),
    ...(fields.headers === undefined ? {} : { headers: fields.headers }),
  };
}

/**
 * Merges what we derived from cache settings with what the user wrote in a
 * model profile. The profile wins: an explicit setting in config must never be
 * silently overwritten by a default we chose.
 */
export function mergeProviderOptions(
  derived: ProviderOptionsMap | undefined,
  fromProfile: ProviderOptionsMap | undefined,
): ProviderOptionsMap | undefined {
  if (derived === undefined) return fromProfile;
  if (fromProfile === undefined) return derived;

  const merged: ProviderOptionsMap = { ...derived };
  for (const [namespace, values] of Object.entries(fromProfile)) {
    merged[namespace] = { ...merged[namespace], ...values };
  }
  return merged;
}
