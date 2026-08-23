import { defaultApiKeyEnv, loadConfig, maskSecret, redactConfig } from "@agent/core";

/**
 * `agent config show` answers "which settings is the agent actually running
 * with" — merged result, where each layer came from, and whether every
 * provider can find its key. Never the key itself.
 */

export function configShow(): string {
  const { config, origins, configFile } = loadConfig();

  const keyStatus = Object.entries(config.providers).map(([name, provider]) => {
    const variable = provider.apiKeyEnv ?? defaultApiKeyEnv(name);
    const resolved = provider.apiKey ?? process.env[variable];
    return `  ${name.padEnd(16)} ${variable.padEnd(24)} ${maskSecret(resolved)}`;
  });

  return [
    JSON.stringify(redactConfig(config), null, 2),
    "",
    `sources: ${origins.join(" < ")}`,
    `config file: ${configFile ?? "(none)"}`,
    "",
    "provider keys:",
    ...keyStatus,
  ].join("\n");
}

export function configPath(): string {
  const { paths, configFile } = loadConfig();

  return [
    `project: ${paths.project}`,
    `user:    ${paths.user}`,
    `data:    ${paths.data}`,
    `in use:  ${configFile ?? "(none — using defaults)"}`,
  ].join("\n");
}
