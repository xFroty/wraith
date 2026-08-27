import {
  APP_NAME,
  createProviderRegistry,
  type LoadedConfig,
} from "@wraith-ai/core";

/**
 * The two ways a key source surprises somebody, said once at the start of a run.
 *
 * We inform rather than ask (§5.14). Claude Code prompts here, but their reason
 * does not apply to us: there, an API key moves billing off a subscription onto
 * a different account, which the user may not have intended. Every source we
 * have is the same kind of key for the same provider, so the only real problem
 * is not knowing which one won — and that is answered by saying so, not by
 * stopping to ask. Asking would also need somewhere to remember the answer, and
 * a file invented for one bit has no reader.
 *
 * Silence is the normal case on purpose: a key exported in a shell, with no
 * competitor, is exactly what CI does and deserves no output at all. Both lines
 * go to stderr, so `--json` on stdout stays clean.
 */
export function surprisingKeySources(loaded: LoadedConfig): string[] {
  const { config, paths, credentialProviders, workspaceEnvKeys } = loaded;
  const registry = createProviderRegistry(config, (variable) => process.env[variable]);
  const stored = new Set(credentialProviders);
  const declaredInWorkspace = new Set(workspaceEnvKeys);

  const lines: string[] = [];

  for (const name of registry.providerNames()) {
    const origin = registry.keyOrigin(name);
    if (origin.source !== "env") continue;

    if (declaredInWorkspace.has(origin.variable)) {
      lines.push(
        `note: using ${origin.variable} from ${paths.projectEnvFile} — that file is inside the workspace, where the agent reads without asking.`,
      );
    }

    // Somebody ran `key set` and the environment is quietly overruling it. This
    // is the one that reads as "the command did nothing".
    if (stored.has(name)) {
      lines.push(
        `note: using ${origin.variable}; the key stored for ${name} is being ignored. Run "${APP_NAME} key list" to see every source.`,
      );
    }
  }

  return lines;
}
