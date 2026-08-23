import { defaultApiKeyEnv, loadConfig, maskSecret, redactConfig } from "@wraith-ai/core";

/**
 * `wraith config show` answers "which settings is the agent actually running
 * with" — merged result, which layers contributed, and whether every provider
 * can find its key. Never the key itself.
 */

export function configShow(): string {
  const { config, origins, configFiles } = loadConfig();

  const keyStatus = Object.entries(config.providers).map(([name, provider]) => {
    const variable = provider.apiKeyEnv ?? defaultApiKeyEnv(name);
    const resolved = provider.apiKey ?? process.env[variable];
    return `  ${name.padEnd(16)} ${variable.padEnd(24)} ${maskSecret(resolved)}`;
  });

  return [
    JSON.stringify(redactConfig(config), null, 2),
    "",
    `sources: ${origins.join(" < ")}`,
    "config files:",
    ...(configFiles.length === 0 ? ["  (none — using defaults)"] : configFiles.map((f) => `  ${f}`)),
    "",
    "provider keys:",
    ...keyStatus,
  ].join("\n");
}

export function configPath(): string {
  const { paths, configFiles } = loadConfig();

  return [
    "project:",
    `  config       ${paths.projectConfig}`,
    `  local        ${paths.projectLocalConfig}`,
    `  prompt       ${paths.projectPrompt}`,
    "user:",
    `  config       ${paths.userConfig}`,
    `  prompt       ${paths.userPrompt}`,
    "data:",
    `  directory    ${paths.dataDir}`,
    `  sessions     ${paths.sessionsDir}`,
    "",
    `in use: ${configFiles.length === 0 ? "(none — using defaults)" : configFiles.join(", ")}`,
  ].join("\n");
}
