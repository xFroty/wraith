import {
  APP_NAME,
  SERVICE_KEY_ENV,
  createProviderRegistry,
  type LoadedConfig,
} from "@wraith-ai/core";
import { loadsDotEnv } from "./trust";

/**
 * The two ways a key source surprises somebody, said once at a run's start.
 *
 * Informs and never asks, and says which source is in use. Prints nothing for a
 * key exported in the shell with no stored key to compete with. Both lines go
 * to stderr, so `--json` on stdout stays clean.
 */
export function surprisingKeySources(loaded: LoadedConfig): string[] {
  const { config, paths, credentialProviders, workspaceEnvKeys } = loaded;
  const registry = createProviderRegistry(config, { env: (variable) => process.env[variable] });
  const stored = new Set(credentialProviders);
  const declaredInWorkspace = new Set(loadsDotEnv() ? workspaceEnvKeys : []);

  const lines: string[] = [];

  // Every key that came from the environment: the providers', then web search's.
  const fromEnv: { name: string; variable: string; stored: boolean }[] = [];
  for (const name of registry.providerNames()) {
    const origin = registry.keyOrigin(name);
    if (origin.source !== "env") continue;
    fromEnv.push({ name, variable: origin.variable, stored: stored.has(name) });
  }
  const search = SERVICE_KEY_ENV.exa;
  if (config.web.search.enabled && (process.env[search] ?? "") !== "") {
    fromEnv.push({ name: "exa", variable: search, stored: loaded.serviceKeys.exa !== undefined });
  }

  for (const key of fromEnv) {
    if (declaredInWorkspace.has(key.variable)) {
      lines.push(
        `note: using ${key.variable} from ${paths.projectEnvFile} — that file is inside the workspace, where the agent reads without asking.`,
      );
    }

    // The environment overrides a stored key, so `key set` looks like it did
    // nothing.
    if (key.stored) {
      lines.push(
        `note: using ${key.variable}; the key stored for ${key.name} is being ignored. Run "${APP_NAME} key list" to see every source.`,
      );
    }
  }

  return lines;
}
