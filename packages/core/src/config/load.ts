import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { WRAITH, type AppIdentity, envVar } from "../app";
import { AgentError } from "../errors";
import { type AppPaths, resolveAppPaths } from "./paths";
import {
  type Config,
  type ConfigInput,
  configSchema,
  credentialsSchema,
  defaultApiKeyEnv,
} from "./schema";

/**
 * Precedence, lowest to highest:
 *   schema defaults → user config → project config → project local config
 *   → credentials → environment → explicit overrides
 *
 * Everything arrives here as a partial input; the schema fills the gaps
 * exactly once. This is the only module in the core allowed to read
 * process.env (§4).
 *
 * A library host skips all of this and parses its own object with
 * `configSchema` — no disk, no home directory, no environment.
 */

export type ConfigOrigin =
  | "defaults"
  | "user"
  | "project"
  | "local"
  | "credentials"
  | "env"
  | "overrides";

export interface LoadedConfig {
  config: Config;
  paths: AppPaths;
  /** Which layers actually contributed, for `wraith config show`. */
  origins: ConfigOrigin[];
  /** Config files that were read, in the order they were applied. */
  configFiles: string[];
  /**
   * Providers whose key came from `credentials.json` rather than the config
   * files. `wraith key list` needs this to say which file to blame; the key
   * itself never leaves this module (§5.14).
   */
  credentialProviders: string[];
  /**
   * Keys stored for providers that are not configured at all. Without this the
   * file looks right, the key is ignored, and nothing says so.
   */
  strandedCredentials: string[];
  /**
   * Provider key variables declared by a `.env` inside the project.
   *
   * Reported because `process.env` cannot tell the two apart: a key exported in
   * a shell and a key sitting in a file the agent reads without asking look
   * identical from the inside. Only one of those is a problem, and it is
   * exactly the one M6 exists to move away from — so it has to be surfaced by
   * whatever the user is looking at, not only by a command they might run.
   *
   * The name only, never the value: this is not a `.env` parser, and filling
   * `process.env` stays the runtime's job (§5.14).
   */
  workspaceEnvKeys: string[];
}

export interface LoadConfigOptions {
  cwd?: string;
  home?: string;
  platform?: string;
  env?: Record<string, string | undefined>;
  overrides?: ConfigInput;
  /** Which product's directories and variables to look for (§5.15). */
  app?: AppIdentity;
  /** Injectable so tests never touch the disk. Returns null when absent. */
  readFile?: (path: string) => string | null;
  /** Same, for the walk up to the project root (`paths.ts`). */
  hasProjectDir?: (directory: string) => boolean;
}

function defaultReadFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function defaultHasProjectDir(app: AppIdentity): (directory: string) => boolean {
  return (directory) => {
    try {
      return statSync(join(directory, app.projectDirName)).isDirectory();
    } catch {
      return false;
    }
  };
}

/**
 * Whether the project's `.env` declares a variable — the name, never the value.
 *
 * Deliberately not a `.env` parser and it must not become one (§5.14): by the
 * time this runs the runtime has already loaded the file, and the question here
 * is a different one. Anchored per line, so a name mentioned inside a comment
 * or somebody else's value does not count.
 */
function declaredInEnvFile(
  envFile: string,
  variables: readonly string[],
  readFile: (path: string) => string | null,
): string[] {
  if (variables.length === 0) return [];
  const contents = readFile(envFile);
  if (contents === null) return [];

  return variables.filter((variable) =>
    new RegExp(
      `^[ \\t]*(?:export[ \\t]+)?${variable.replace(/[^A-Za-z0-9_]/g, "\\$&")}[ \\t]*=`,
      "m",
    ).test(contents),
  );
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

const TRUE_WORDS = new Set(["1", "true", "yes", "on"]);
const FALSE_WORDS = new Set(["0", "false", "no", "off"]);

function readBoolean(raw: string, variable: string): boolean {
  const word = raw.trim().toLowerCase();
  if (TRUE_WORDS.has(word)) return true;
  if (FALSE_WORDS.has(word)) return false;
  throw new AgentError("config/invalid", `${variable} must be true or false, got "${raw}"`, {
    details: { variable, value: raw },
  });
}

/**
 * Provider API keys are deliberately absent here: they are read by the
 * provider registry from each provider's `apiKeyEnv`, so a secret never lands
 * in the Config object that gets printed, logged or serialised.
 */
function fromEnvironment(
  env: Record<string, string | undefined>,
  app: AppIdentity,
): Record<string, unknown> {
  const limits: Record<string, unknown> = {};
  const permissions: Record<string, unknown> = {};
  const session: Record<string, unknown> = {};
  const cache: Record<string, unknown> = {};
  const root: Record<string, unknown> = {};

  const read = (name: string): string | undefined => env[envVar(name, app)];

  const model = read("MODEL");
  if (model) root.defaultModel = model;

  const logLevel = read("LOG_LEVEL");
  if (logLevel) root.logLevel = logLevel;

  const maxSteps = read("MAX_STEPS");
  if (maxSteps) limits.maxSteps = readNumber(maxSteps, envVar("MAX_STEPS", app));

  const toolTimeout = read("TOOL_TIMEOUT_MS");
  if (toolTimeout) limits.toolTimeoutMs = readNumber(toolTimeout, envVar("TOOL_TIMEOUT_MS", app));

  const permissionsMode = read("PERMISSIONS_MODE");
  if (permissionsMode) permissions.mode = permissionsMode;

  const sessionStore = read("SESSION_STORE");
  if (sessionStore) session.store = sessionStore;

  const sessionDir = read("SESSION_DIR");
  if (sessionDir) session.dir = sessionDir;

  // Worth an environment variable of its own: turning the cache off for one
  // run is how you find out what it was actually buying you.
  const cacheEnabled = read("CACHE");
  if (cacheEnabled) cache.enabled = readBoolean(cacheEnabled, envVar("CACHE", app));

  const cacheTtl = read("CACHE_TTL");
  if (cacheTtl) cache.ttl = cacheTtl;

  if (Object.keys(limits).length > 0) root.limits = limits;
  if (Object.keys(permissions).length > 0) root.permissions = permissions;
  if (Object.keys(session).length > 0) root.session = session;
  if (Object.keys(cache).length > 0) root.cache = cache;

  return root;
}

export function loadConfig(options: LoadConfigOptions = {}): LoadedConfig {
  const env = options.env ?? process.env;
  const readFile = options.readFile ?? defaultReadFile;
  const app = options.app ?? WRAITH;

  const paths = resolveAppPaths({
    cwd: options.cwd ?? process.cwd(),
    home: options.home ?? homedir(),
    platform: options.platform ?? process.platform,
    env,
    app,
    hasProjectDir: options.hasProjectDir ?? defaultHasProjectDir(app),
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

  const fromEnv = fromEnvironment(env, app);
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

  // Applied after the schema, not merged before it: a stored key must not be
  // able to conjure a provider entry that has no `type`, and the schema's own
  // default providers have to exist before a key can be attached to one.
  const credentials = readCredentials(paths.userCredentials, readFile);
  const credentialProviders: string[] = [];
  const strandedCredentials: string[] = [];
  const providers: Config["providers"] = { ...parsed.data.providers };

  for (const [name, entry] of Object.entries(credentials)) {
    const provider = providers[name];
    if (provider === undefined) {
      strandedCredentials.push(name);
      continue;
    }
    // Beats an inline key: the stored one is personal, the config file is shared
    // with the team. Same reasoning as config.local.json over config.json.
    providers[name] = { ...provider, apiKey: entry.apiKey };
    credentialProviders.push(name);
  }

  if (credentialProviders.length > 0) origins.push("credentials");

  const keyVariables = Object.entries(providers).map(
    ([name, provider]) => provider.apiKeyEnv ?? defaultApiKeyEnv(name),
  );

  return {
    config: { ...parsed.data, providers },
    paths,
    origins,
    configFiles,
    credentialProviders,
    strandedCredentials,
    workspaceEnvKeys: declaredInEnvFile(paths.projectEnvFile, keyVariables, readFile),
  };
}

function readCredentials(
  path: string,
  readFile: (path: string) => string | null,
): Record<string, { apiKey: string }> {
  const contents = readFile(path);
  if (contents === null) return {};

  const parsed = credentialsSchema.safeParse(parseFile(path, contents));
  if (!parsed.success) {
    // Named separately from config/invalid: the fix is a different command and
    // a different file, and the message must not quote the value it rejected.
    throw new AgentError(
      "config/invalid",
      `Credentials file is not in the expected shape: ${path}. Expected {"<provider>": {"apiKey": "..."}}.`,
      { details: { path } },
    );
  }
  return parsed.data;
}

/** Config with any inline provider keys masked, safe to print or log. */
export function redactConfig(config: Config): Config {
  const providers: Config["providers"] = {};
  for (const [name, provider] of Object.entries(config.providers)) {
    providers[name] = provider.apiKey === undefined ? provider : { ...provider, apiKey: "***" };
  }
  return { ...config, providers };
}
