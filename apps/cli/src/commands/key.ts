import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  APP_NAME,
  createProviderRegistry,
  credentialsSchema,
  loadConfig,
  type Credentials,
  type ProviderKeyOrigin,
} from "@wraith-ai/core";
import type { CliIO } from "../io";

/**
 * Provider API keys, stored outside the workspace (§5.14).
 *
 * Not `auth login`: nothing here authenticates. The user pastes a key they
 * already have, and the command's whole job is to put it somewhere the agent
 * cannot read on the model's behalf — which `.env` in the project directory is
 * not, because reads inside the workspace need no approval.
 *
 * The key is asked for rather than taken as an argument, so it stays out of the
 * shell history and out of the process list.
 */

const FILE_MODE = 0o600;

async function readCredentials(path: string): Promise<Credentials> {
  let contents: string;
  try {
    contents = await readFile(path, "utf8");
  } catch {
    return {};
  }
  // A damaged file is not a reason to refuse to fix it, but it is a reason not
  // to overwrite silently — loadConfig has already reported it by this point.
  const parsed = credentialsSchema.safeParse(JSON.parse(contents.replace(/^﻿/, "")));
  return parsed.success ? parsed.data : {};
}

async function writeCredentials(path: string, credentials: Credentials): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(credentials, null, 2)}\n`, {
    encoding: "utf8",
    mode: FILE_MODE,
  });
  // `mode` on writeFile applies to a file being created; an existing one keeps
  // whatever it had. On Windows this is close to a no-op, and the defence there
  // is the profile directory's own access control.
  await chmod(path, FILE_MODE).catch(() => undefined);
}

function describeOrigin(origin: ProviderKeyOrigin, fromCredentials: boolean): string {
  switch (origin.source) {
    case "env":
      return origin.variable;
    case "config":
      return fromCredentials ? "credentials.json" : "config file";
    default:
      return `(none — set ${origin.variable} or run "${APP_NAME} key set")`;
  }
}

export async function keySet(provider: string | undefined, io: CliIO): Promise<string> {
  const { config, paths } = loadConfig();

  if (provider === undefined || provider === "") {
    const names = Object.keys(config.providers).join(", ");
    return `Usage: ${APP_NAME} key set <provider>\nConfigured providers: ${names || "(none)"}`;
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

  const credentials = await readCredentials(paths.userCredentials);
  credentials[provider] = { apiKey: trimmed };
  await writeCredentials(paths.userCredentials, credentials);

  const lines = [`Stored the key for ${provider} in ${paths.userCredentials}.`];

  if (config.providers[provider] === undefined) {
    lines.push(
      "",
      `Note: "${provider}" is not a configured provider, so this key will not be used yet.`,
      `Add it under "providers" in your config, then run "${APP_NAME} key list".`,
    );
  }

  const variable = config.providers[provider]?.apiKeyEnv ?? `${provider.toUpperCase()}_API_KEY`;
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

export function keyList(): string {
  const { config, paths, credentialProviders, strandedCredentials, workspaceEnvKeys } = loadConfig();
  const registry = createProviderRegistry(config, (variable) => process.env[variable]);
  const stored = new Set(credentialProviders);
  // An environment variable looks the same whether it came from the shell or
  // from a file inside the workspace. Only one of those is a problem, and it is
  // the one nobody notices (§8.2.5). The detection lives in the core so the TUI
  // and any other host report it from the same place.
  const fromWorkspace = new Set(workspaceEnvKeys);
  const inWorkspace: string[] = [];

  const rows = registry.providerNames().map((name) => {
    const origin = registry.keyOrigin(name);
    const mark = origin.source === "none" ? " " : "✓";
    const viaFile = origin.source === "env" && fromWorkspace.has(origin.variable);
    if (viaFile) inWorkspace.push(origin.variable);
    const via = viaFile ? " (from .env in this project)" : "";
    return `  ${mark} ${name.padEnd(16)} ${describeOrigin(origin, stored.has(name))}${via}`;
  });

  const lines = [
    "provider keys — which source wins, never the key itself:",
    ...(rows.length === 0 ? ["  (no providers configured)"] : rows),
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

export async function keyRemove(provider: string | undefined): Promise<string> {
  const { paths } = loadConfig();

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
