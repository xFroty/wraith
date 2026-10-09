import {
  APP_NAME,
  PROJECT_DIR_NAME,
  createProviderRegistry,
  type CatalogModel,
} from "@wraith-ai/core";
import { capabilityCachePath, loadCapabilities } from "../capabilities";
import { loadHostConfig } from "../host-config";
import { providerEnv, type Scope } from "../trust";

/**
 * Two views, because they answer different questions: what did I configure,
 * and what does the provider actually offer today.
 */

export function modelsList(scope: Scope): string {
  const loaded = loadHostConfig(scope);
  const { config } = loaded;
  const registry = createProviderRegistry(config, { env: providerEnv(loaded) });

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
  const { config, paths } = loadHostConfig(scope);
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

/** A per-token rate times a million is a float with a tail; nobody reads past four places. */
const rate = (price: number): string => String(Number(price.toFixed(4)));

function priceOf(model: CatalogModel): string {
  const { inputPricePerMillion: input, outputPricePerMillion: output } = model;
  if (input === undefined) return "";
  // OpenRouter marks a router this way: what it costs depends on where it sends you.
  if (input < 0 || (output ?? 0) < 0) return "  price varies";
  return `  $${rate(input)}/${output === undefined ? "?" : rate(output)} per 1M`;
}

/**
 * `others` are named last, where a long list leaves the eye: with no provider
 * asked for, the first one answers, and the rest would otherwise go unmentioned.
 */
export function formatRemoteModels(
  name: string,
  models: readonly CatalogModel[],
  others: readonly string[] = [],
): string {
  const also =
    others.length === 0
      ? []
      : ["", `also configured: ${others.join(", ")} — ${APP_NAME} models remote <provider>`];

  if (models.length === 0) return [`${name}: no models reported.`, ...also].join("\n");

  return [
    `${name}: ${models.length} models`,
    ...models.map((model) => {
      const context =
        model.contextLength === undefined ? "" : `  ctx=${model.contextLength.toLocaleString()}`;
      return `  ${model.id}${context}${priceOf(model)}`;
    }),
    ...also,
  ].join("\n");
}

export async function modelsRemote(scope: Scope, providerName?: string): Promise<string> {
  const loaded = loadHostConfig(scope);
  const { config } = loaded;
  const registry = createProviderRegistry(config, { env: providerEnv(loaded) });

  const names = registry.providerNames();
  const name = providerName ?? names[0];
  if (name === undefined) return "No providers configured.";

  const others = providerName === undefined ? names.filter((other) => other !== name) : [];
  return formatRemoteModels(name, await registry.listModels(name), others);
}
