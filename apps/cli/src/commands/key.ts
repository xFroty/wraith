import {
  APP_NAME,
  SERVICE_KEY_ENV,
  createProviderRegistry,
  type LoadedConfig,
  type ProviderKeyOrigin,
  type ServiceName,
} from "@wraith-ai/core";
import { readCredentials, storeKey, writeCredentials } from "../credentials";
import { loadHostConfig } from "../host-config";
import type { CliIO } from "../io";
import { searchKey } from "../tool-options";
import { providerEnv, type Scope } from "../trust";

/**
 * API keys, stored outside the workspace (§5.14): a provider's, or the one for
 * web search, which is not a provider and so has no entry in the config.
 *
 * Not `auth login`: nothing here authenticates. The user pastes a key they
 * already have, and the command's whole job is to put it somewhere the agent
 * cannot read on the model's behalf — which `.env` in the project directory is
 * not, because reads inside the workspace need no approval.
 *
 * The key is asked for rather than taken as an argument, so it stays out of the
 * shell history and out of the process list.
 */

function describeOrigin(name: string, origin: ProviderKeyOrigin, fromCredentials: boolean): string {
  switch (origin.source) {
    case "env":
      return origin.variable;
    case "config":
      return fromCredentials ? "credentials.json" : "config file";
    case "sign-in":
      return `(no key — signs in with "${APP_NAME} login ${name}")`;
    default:
      return `(none — set ${origin.variable} or run "${APP_NAME} key set")`;
  }
}

function isService(name: string): name is ServiceName {
  return Object.hasOwn(SERVICE_KEY_ENV, name);
}

/** The search key's row in `key list`: it works without one, so "none" is not a fault. */
function searchRow(loaded: LoadedConfig, viaFile: boolean): string {
  const name = "exa".padEnd(16);
  if (!loaded.config.web.search.enabled) return `    ${name} (off — web.search.enabled)`;
  const { source } = searchKey(loaded);
  if (source === "env") {
    return `  ✓ ${name} ${SERVICE_KEY_ENV.exa}${viaFile ? " (from .env in this project)" : ""}`;
  }
  if (source === "stored") return `  ✓ ${name} credentials.json`;
  return `  · ${name} (no key — "${APP_NAME} key set exa" lifts the free quota)`;
}

export async function keySet(provider: string | undefined, io: CliIO, scope: Scope): Promise<string> {
  const { config, paths } = loadHostConfig(scope);

  if (provider === undefined || provider === "") {
    const names = Object.keys(config.providers).join(", ");
    return [
      `Usage: ${APP_NAME} key set <provider>`,
      `Configured providers: ${names || "(none)"}`,
      `Also: ${Object.keys(SERVICE_KEY_ENV).join(", ")} (web search)`,
    ].join("\n");
  }

  if (!io.interactive) {
    // Refusing beats reading a key off a pipe: this command exists to keep the
    // key out of places that record it, and a pipe is usually a script file.
    return `No terminal to ask on. Set the key in the environment for this run, or run "${APP_NAME} key set ${provider}" from a terminal.`;
  }

  const key = await io.readSecret(`Key for ${provider} (input hidden): `);
  if (key === undefined) return "Cancelled. Nothing was written.";

  const trimmed = key.trim();
  if (trimmed === "") return "No key entered. Nothing was written.";

  await storeKey(paths.userCredentials, provider, trimmed);

  const lines = [`Stored the key for ${provider} in ${paths.userCredentials}.`];
  const service = isService(provider);

  if (service && !config.web.search.enabled) {
    lines.push("", "Note: web search is off (web.search.enabled), so this key will not be used yet.");
  } else if (!service && config.providers[provider] === undefined) {
    lines.push(
      "",
      `Note: "${provider}" is not a configured provider, so this key will not be used yet.`,
      `Add it under "providers" in your config, then run "${APP_NAME} key list".`,
    );
  }

  const variable = service
    ? SERVICE_KEY_ENV[provider]
    : (config.providers[provider]?.apiKeyEnv ?? `${provider.toUpperCase()}_API_KEY`);
  if (process.env[variable] !== undefined && process.env[variable] !== "") {
    // The one case where storing a key changes nothing, and the reason
    // `key list` exists at all: the environment still wins (§5.14).
    lines.push(
      "",
      `Note: ${variable} is set in this environment and takes precedence over the stored key.`,
      `Unset it, or run "${APP_NAME} key list" to see which source is winning.`,
    );
  }

  return lines.join("\n");
}

export function keyList(scope: Scope): string {
  const loaded = loadHostConfig(scope);
  const { config, paths, credentialProviders, strandedCredentials, workspaceEnvKeys } = loaded;
  const registry = createProviderRegistry(config, { env: providerEnv(loaded) });
  const stored = new Set(credentialProviders);
  // An environment variable looks the same whether it came from the shell or
  // from a file inside the workspace. Only one of those is a problem, and it is
  // the one nobody notices (§8.2.5). The detection lives in the core so the TUI
  // and any other host report it from the same place.
  const fromWorkspace = new Set(workspaceEnvKeys);
  const inWorkspace: string[] = [];

  const rows = registry.providerNames().map((name) => {
    const origin = registry.keyOrigin(name);
    const mark = origin.source === "none" ? " " : origin.source === "sign-in" ? "·" : "✓";
    const viaFile = origin.source === "env" && fromWorkspace.has(origin.variable);
    if (viaFile) inWorkspace.push(origin.variable);
    const via = viaFile ? " (from .env in this project)" : "";
    return `  ${mark} ${name.padEnd(16)} ${describeOrigin(name, origin, stored.has(name))}${via}`;
  });

  const searchVariable = SERVICE_KEY_ENV.exa;
  const searchViaFile =
    config.web.search.enabled &&
    searchKey(loaded).source === "env" &&
    fromWorkspace.has(searchVariable);
  if (searchViaFile) inWorkspace.push(searchVariable);

  const lines = [
    "provider keys — which source wins, never the key itself:",
    ...(rows.length === 0 ? ["  (no providers configured)"] : rows),
    "",
    "web search — works without a key, on a free quota per address:",
    searchRow(loaded, searchViaFile),
    "",
    `stored in: ${paths.userCredentials}`,
  ];

  if (inWorkspace.length > 0) {
    lines.push(
      "",
      `Warning: the .env in ${paths.projectRoot} declares ${inWorkspace.join(", ")}.`,
      "That file is inside the workspace, where the agent reads without asking —",
      `so the key is one read_file away from the model. Run "${APP_NAME} key set <provider>"`,
      "to store it outside the workspace instead.",
    );
  }

  if (strandedCredentials.length > 0) {
    lines.push(
      "",
      `Stored for providers that are not configured, so unused: ${strandedCredentials.join(", ")}.`,
      `Add them under "providers" in your config, or run "${APP_NAME} key rm <provider>".`,
    );
  }

  return lines.join("\n");
}

export async function keyRemove(provider: string | undefined, scope: Scope): Promise<string> {
  const { paths } = loadHostConfig(scope);

  if (provider === undefined || provider === "") {
    return `Usage: ${APP_NAME} key rm <provider>`;
  }

  const credentials = await readCredentials(paths.userCredentials);
  if (credentials[provider] === undefined) {
    return `No stored key for ${provider} in ${paths.userCredentials}.`;
  }

  delete credentials[provider];
  await writeCredentials(paths.userCredentials, credentials);
  return `Removed the stored key for ${provider}.`;
}
