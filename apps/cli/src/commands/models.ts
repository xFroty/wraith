import { APP_NAME, PROJECT_DIR_NAME, createProviderRegistry, loadConfig } from "@wraith-ai/core";
import { capabilityCachePath, loadCapabilities } from "../capabilities";
import { providerEnv, type Scope } from "../trust";

/**
 * Two views, because they answer different questions: what did I configure,
 * and what does the provider actually offer today.
 */

export function modelsList(scope: Scope): string {
  const loaded = loadConfig(scope);
  const { config } = loaded;
  const registry = createProviderRegistry(config, providerEnv(loaded));

  const lines: string[] = ["providers:"];
  for (const name of registry.providerNames()) {
    const provider = config.providers[name];
    const target = provider?.baseURL ?? "(vendor default)";
    lines.push(`  ${name.padEnd(16)} ${provider?.type ?? "?"}  ${target}`);
  }

  const profiles = registry.profileNames();
  lines.push("", "model profiles:");
  if (profiles.length === 0) {
    lines.push(`  (none configured — add them under "models" in ${PROJECT_DIR_NAME}/config.json)`);
  }
  for (const name of profiles) {
    const profile = config.models[name];
    const marker = name === config.defaultModel ? "*" : " ";
    const effort = profile?.reasoning === undefined ? "" : `  reasoning=${profile.reasoning}`;
    lines.push(`${marker} ${name.padEnd(16)} ${profile?.model ?? "?"}${effort}`);
  }

  lines.push("", `default: ${config.defaultModel ?? "(not set)"}`);
  lines.push(`run "${APP_NAME} models remote [provider]" to list what a provider offers`);
  return lines.join("\n");
}

/**
 * The only command that goes to models.dev on purpose. Everything else reads
 * the cache, because a cold start must not wait on a network (§5.9).
 */
export async function modelsRefresh(scope: Scope): Promise<string> {
  const { config, paths } = loadConfig(scope);
  if (config.capabilities.source === "off") {
    return 'Capability catalog is switched off (capabilities.source = "off").';
  }

  const { catalog } = await loadCapabilities(config, paths.cacheDir);
  if (catalog === undefined) return "Capability catalog is unavailable.";

  const outcome = await catalog.refresh();
  const models = Object.values(catalog.index.byProvider).reduce(
    (total, table) => total + Object.keys(table).length,
    0,
  );

  const described = {
    updated: "downloaded a new catalog",
    unchanged: "catalog unchanged (304)",
    unavailable: "could not reach models.dev — keeping what was cached",
  }[outcome];

  return [
    `${described}.`,
    `${models} models across ${Object.keys(catalog.index.byProvider).length} configured provider(s), ${Object.keys(catalog.index.byModel).length} known model ids.`,
    `cache: ${capabilityCachePath(paths.cacheDir)}`,
  ].join("\n");
}

export async function modelsRemote(scope: Scope, providerName?: string): Promise<string> {
  const loaded = loadConfig(scope);
  const { config } = loaded;
  const registry = createProviderRegistry(config, providerEnv(loaded));

  const name = providerName ?? registry.providerNames()[0];
  if (name === undefined) return "No providers configured.";

  const models = await registry.listModels(name);
  if (models.length === 0) return `${name}: no models reported.`;

  return [
    `${name}: ${models.length} models`,
    ...models.map((model) => {
      const context =
        model.contextLength === undefined ? "" : `  ctx=${model.contextLength.toLocaleString()}`;
      const price =
        model.inputPricePerMillion === undefined
          ? ""
          : `  $${model.inputPricePerMillion}/${model.outputPricePerMillion ?? "?"} per 1M`;
      return `  ${model.id}${context}${price}`;
    }),
  ].join("\n");
}
