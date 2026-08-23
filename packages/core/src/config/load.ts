import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { envVar } from "../app";
import { AgentError } from "../errors";
import { type AppPaths, resolveAppPaths } from "./paths";
import { type Config, type ConfigInput, configSchema } from "./schema";

/**
 * Precedence, lowest to highest:
 *   schema defaults → user config → project config → project local config
 *   → environment → explicit overrides
 *
 * Everything arrives here as a partial input; the schema fills the gaps
 * exactly once. This is the only module in the core allowed to read
 * process.env (§4).
 *
 * A library host skips all of this and parses its own object with
 * `configSchema` — no disk, no home directory, no environment.
 */

export type ConfigOrigin = "defaults" | "user" | "project" | "local" | "env" | "overrides";

export interface LoadedConfig {
  config: Config;
  paths: AppPaths;
  /** Which layers actually contributed, for `wraith config show`. */
  origins: ConfigOrigin[];
  /** Config files that were read, in the order they were applied. */
  configFiles: string[];
}

export interface LoadConfigOptions {
  cwd?: string;
  home?: string;
  platform?: string;
  env?: Record<string, string | undefined>;
  overrides?: ConfigInput;
  /** Injectable so tests never touch the disk. Returns null when absent. */
  readFile?: (path: string) => string | null;
}

function defaultReadFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Objects merge recursively; arrays and scalars are replaced wholesale. */
function deepMerge(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const existing = result[key];
    result[key] =
      isPlainObject(existing) && isPlainObject(value) ? deepMerge(existing, value) : value;
  }
  return result;
}

function parseFile(path: string, contents: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    // Windows editors and PowerShell happily save JSON with a byte order mark,
    // which JSON.parse rejects. Dropping it is kinder than blaming the user.
    parsed = JSON.parse(contents.replace(/^﻿/, ""));
  } catch (cause) {
    throw new AgentError("config/unreadable", `Config file is not valid JSON: ${path}`, {
      cause,
      details: { path },
    });
  }
  if (!isPlainObject(parsed)) {
    throw new AgentError("config/unreadable", `Config file must contain an object: ${path}`, {
      details: { path },
    });
  }
  return parsed;
}

function readNumber(raw: string, variable: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new AgentError("config/invalid", `${variable} must be a number, got "${raw}"`, {
      details: { variable, value: raw },
    });
  }
  return value;
}

/**
 * Provider API keys are deliberately absent here: they are read by the
 * provider registry from each provider's `apiKeyEnv`, so a secret never lands
 * in the Config object that gets printed, logged or serialised.
 */
function fromEnvironment(env: Record<string, string | undefined>): Record<string, unknown> {
  const limits: Record<string, unknown> = {};
  const permissions: Record<string, unknown> = {};
  const session: Record<string, unknown> = {};
  const root: Record<string, unknown> = {};

  const read = (name: string): string | undefined => env[envVar(name)];

  const model = read("MODEL");
  if (model) root.defaultModel = model;

  const logLevel = read("LOG_LEVEL");
  if (logLevel) root.logLevel = logLevel;

  const maxSteps = read("MAX_STEPS");
  if (maxSteps) limits.maxSteps = readNumber(maxSteps, envVar("MAX_STEPS"));

  const toolTimeout = read("TOOL_TIMEOUT_MS");
  if (toolTimeout) limits.toolTimeoutMs = readNumber(toolTimeout, envVar("TOOL_TIMEOUT_MS"));

  const permissionsMode = read("PERMISSIONS_MODE");
  if (permissionsMode) permissions.mode = permissionsMode;

  const sessionStore = read("SESSION_STORE");
  if (sessionStore) session.store = sessionStore;

  const sessionDir = read("SESSION_DIR");
  if (sessionDir) session.dir = sessionDir;

  if (Object.keys(limits).length > 0) root.limits = limits;
  if (Object.keys(permissions).length > 0) root.permissions = permissions;
  if (Object.keys(session).length > 0) root.session = session;

  return root;
}

export function loadConfig(options: LoadConfigOptions = {}): LoadedConfig {
  const env = options.env ?? process.env;
  const readFile = options.readFile ?? defaultReadFile;

  const paths = resolveAppPaths({
    cwd: options.cwd ?? process.cwd(),
    home: options.home ?? homedir(),
    platform: options.platform ?? process.platform,
    env,
  });

  const origins: ConfigOrigin[] = ["defaults"];
  const configFiles: string[] = [];
  let merged: Record<string, unknown> = {};

  const layers: { path: string; origin: ConfigOrigin }[] = [
    { path: paths.userConfig, origin: "user" },
    { path: paths.projectConfig, origin: "project" },
    { path: paths.projectLocalConfig, origin: "local" },
  ];

  for (const layer of layers) {
    const contents = readFile(layer.path);
    if (contents === null) continue;
    merged = deepMerge(merged, parseFile(layer.path, contents));
    configFiles.push(layer.path);
    origins.push(layer.origin);
  }

  const fromEnv = fromEnvironment(env);
  if (Object.keys(fromEnv).length > 0) {
    merged = deepMerge(merged, fromEnv);
    origins.push("env");
  }

  if (options.overrides && Object.keys(options.overrides).length > 0) {
    merged = deepMerge(merged, options.overrides as Record<string, unknown>);
    origins.push("overrides");
  }

  const parsed = configSchema.safeParse(merged);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => ({
      path: issue.path.join("."),
      message: issue.message,
    }));
    const summary = issues.map((issue) => `${issue.path || "(root)"}: ${issue.message}`).join("; ");
    throw new AgentError("config/invalid", `Invalid configuration — ${summary}`, {
      details: { issues },
    });
  }

  return { config: parsed.data, paths, origins, configFiles };
}

/** Config with any inline provider keys masked, safe to print or log. */
export function redactConfig(config: Config): Config {
  const providers: Config["providers"] = {};
  for (const [name, provider] of Object.entries(config.providers)) {
    providers[name] = provider.apiKey === undefined ? provider : { ...provider, apiKey: "***" };
  }
  return { ...config, providers };
}
