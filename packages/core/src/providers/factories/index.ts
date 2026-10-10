import type { ProviderFactoryLoader } from "../types";

/**
 * The single registration point for built-in providers.
 *
 * Loaders are lazy: a static import would pull every vendor SDK into the
 * compiled binary and into startup. Adding a provider takes one file and one
 * line here. Import specifiers must stay literal so the bundler can still find
 * them.
 */
export const builtinProviderFactories: Record<string, ProviderFactoryLoader> = {
  openrouter: () => import("./openrouter").then((module) => module.factory),
  "openai-compatible": () => import("./openai-compatible").then((module) => module.factory),
  "openai-codex": () => import("./openai-codex").then((module) => module.factory),
};
