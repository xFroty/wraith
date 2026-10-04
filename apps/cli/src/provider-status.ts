import type { Config, CredentialStore, ProviderRegistry } from "@wraith-ai/core";
import { SIGN_IN_ALIASES } from "./commands/login";

/**
 * Which providers can answer right now (§5.9.1).
 *
 * Asked by the chat when it starts with no model, to tell "pick a model" from
 * "connect something first", and by the provider screen for its rows. Nothing
 * here is cached: a key stored a moment ago has to read as connected.
 */

export interface ProviderStatus {
  name: string;
  type: string;
  /** Signs in with a browser instead of taking a key (§5.17). */
  signsIn: boolean;
  /** Whether a request through it would get past credentials. */
  ready: boolean;
  /** False for a sign-in the config does not name yet; choosing it adds it. */
  configured: boolean;
}

/**
 * Asks the factory instead of listing types here: only it knows whether it
 * works without a key — a local endpoint does, OpenRouter does not. The model
 * id goes nowhere; building the object is what throws.
 */
async function worksWithoutKey(registry: ProviderRegistry, name: string): Promise<boolean> {
  try {
    await registry.resolve(`${name}:probe`);
    return true;
  } catch {
    return false;
  }
}

/**
 * `only` asks about one provider and offers nothing: a start that has a model
 * needs to know about that model's provider, and asking about the rest would
 * load every factory that has no key just to be told so.
 */
export async function providerStatus(
  config: Config,
  registry: ProviderRegistry,
  credentials: CredentialStore,
  only?: string,
): Promise<ProviderStatus[]> {
  const names = registry.providerNames().filter((name) => only === undefined || name === only);
  const configured = await Promise.all(
    names.map(async (name): Promise<ProviderStatus> => {
      const origin = registry.keyOrigin(name);
      const signsIn = origin.source === "sign-in";
      const ready = signsIn
        ? (await credentials.read(name)) !== undefined
        : origin.source !== "none" || (await worksWithoutKey(registry, name));
      return { name, type: config.providers[name]?.type ?? "", signsIn, ready, configured: true };
    }),
  );

  if (only !== undefined) return configured;

  // A sign-in nobody added yet is still an answer to "how do I connect".
  const offered = Object.entries(SIGN_IN_ALIASES)
    .filter(
      ([name, type]) =>
        config.providers[name] === undefined && !configured.some((provider) => provider.type === type),
    )
    .map(([name, type]): ProviderStatus => ({ name, type, signsIn: true, ready: false, configured: false }));

  return [...configured, ...offered];
}
