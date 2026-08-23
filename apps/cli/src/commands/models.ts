import { APP_NAME, PROJECT_DIR_NAME, createProviderRegistry, loadConfig } from "@wraith-ai/core";

/**
 * Two views, because they answer different questions: what did I configure,
 * and what does the provider actually offer today.
 */

export function modelsList(): string {
  const { config } = loadConfig();
  const registry = createProviderRegistry(config, (variable) => process.env[variable]);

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

export async function modelsRemote(providerName?: string): Promise<string> {
  const { config } = loadConfig();
  const registry = createProviderRegistry(config, (variable) => process.env[variable]);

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
