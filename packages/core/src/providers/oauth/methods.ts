import type { OAuthMethodLoader } from "../oauth";

/**
 * Provider types that sign in rather than take a key, keyed like
 * `builtinProviderFactories` and loaded as lazily (§5.17).
 */
export const builtinOAuthMethods: Record<string, OAuthMethodLoader> = {
  "openai-codex": (app) =>
    import("./openai-codex").then((module) => module.codexOAuth({ originator: app.name })),
};
