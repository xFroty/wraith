import type { ProviderFactoryLoader } from "../types";

/**
 * The single registration point for built-in providers.
 *
 * Loaders are lazy on purpose. A statically imported barrel would pull every
 * vendor SDK into the compiled binary and into startup, even though a given
 * user configures one or two. Adding a provider is one file plus one line
 * here; its SDK is only paid for when that provider is actually used.
 *
 * Import specifiers must stay literal so the bundler can still find them.
 */
export const builtinProviderFactories: Record<string, ProviderFactoryLoader> = {
  openrouter: () => import("./openrouter").then((module) => module.factory),
  "openai-compatible": () => import("./openai-compatible").then((module) => module.factory),
  "openai-codex": () => import("./openai-codex").then((module) => module.factory),
};
