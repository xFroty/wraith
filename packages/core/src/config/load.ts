import { readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";
import type { z } from "zod";
import { LOCAL_CONFIG_FILE_NAME, WRAITH, type AppIdentity, envVar } from "../app";
import { AgentError } from "../errors";
import { projectInstructionFiles } from "./instructions";
import { AGENT_FILE_EXTENSION, type AppPaths, type EntryKind, resolveAppPaths } from "./paths";
import {
  type Config,
  type ConfigInput,
  DEFAULT_INSTRUCTION_FILES,
  configSchema,
  SERVICE_KEY_ENV,
  type ServiceName,
  credentialsSchema,
  defaultApiKeyEnv,
  parseConfig,
} from "./schema";

/**
 * Precedence, lowest to highest: schema defaults → user config → project config
 * → project local config → credentials → environment → explicit overrides.
 *
 * Everything arrives here as a partial input; the schema fills the gaps exactly
 * once. Only this module in the core is allowed to read `process.env`. A
 * library host skips all of this and parses its own object with `configSchema`:
 * no disk, no home directory, no environment.
 */

export type ConfigOrigin =
  | "defaults"
  | "user"
  | "project"
  | "local"
  | "credentials"
  | "env"
  | "overrides";

/** Whether the project's own files may configure this run. The host decides. */
export type ProjectTrust = "trusted" | "untrusted";

/** A setting that was present and not applied — reported, never dropped silently. */
export interface IgnoredSetting {
  /** The file it came from. */
  source: string;
  /** A dotted config path, or a variable name for a `.env` file; `*` for a whole file. */
  setting: string;
  reason: string;
}

/** What a trust decision would change here, found without applying any of it. */
export interface ProjectInspection {
  /** Resolved without a `<APP>_HOME` the workspace declared — a repo must not move `~/.wraith`. */
  paths: AppPaths;
  /** The project's files that exist: its config, its prompt, its agents, its AGENTS.md. */
  files: string[];
  /** Our variables declared by the workspace's `.env` files — names only. */
  variables: { name: string; file: string }[];
}

export interface LoadedConfig<C extends Config = Config> {
  config: C;
  paths: AppPaths;
  /** The decision this was loaded under, echoed for whoever prints the result. */
  project: ProjectTrust;
  /**
   * Every setting present and not applied: what the project was refused, and
   * keys no schema declares, misspelled or another host's.
   */
  ignored: IgnoredSetting[];
  /** Which layers actually contributed, for `wraith config show`. */
  origins: ConfigOrigin[];
  /** Config files that were read, in the order they were applied. */
  configFiles: string[];
  /**
   * Providers whose key came from `credentials.json` rather than the config
   * files; `wraith key list` names that file. The key never leaves this module.
   */
  credentialProviders: string[];
  /**
   * Keys stored for providers that are not configured at all. Without this the
   * file looks right, the key is ignored, and nothing says so.
   */
  strandedCredentials: string[];
  /**
   * Stored keys for services that are not providers (`SERVICE_KEY_ENV`). The
   * host hands one to the tool that needs it, after the environment variable
   * that wins over it.
   */
  serviceKeys: Partial<Record<ServiceName, string>>;
  /**
   * Key variables declared by a `.env` inside the project, for providers and
   * services. The name only, never the value: this is not a `.env` parser, and
   * filling `process.env` stays the runtime's job. They have to be surfaced by
   * whatever the user is looking at, not only by a command they might run,
   * because `process.env` cannot tell a shell export from a `.env` file the
   * agent can read.
   */
  workspaceEnvKeys: string[];
}

export interface LoadConfigOptions {
  /**
   * Required, with no default. `"untrusted"` skips the project's files and the
   * variables its `.env` declares.
   */
  project: ProjectTrust;
  /**
   * The host's own settings, validated and defaulted with the core's.
   * Give `setConfigValue` the same one, or what it writes is never checked.
   */
  extend?: z.ZodObject;
  cwd?: string;
  home?: string;
  platform?: string;
  env?: Record<string, string | undefined>;
  overrides?: ConfigInput;
  /** Which product's directories and variables to look for. */
  app?: AppIdentity;
  /** Injectable so tests never touch the disk. Returns null when absent. */
  readFile?: (path: string) => string | null;
  /** Same, for the walk up to the project root (`paths.ts`). */
  hasProjectDir?: (directory: string) => boolean;
  /** Same, for finding the git checkout and its repository (`paths.ts`). */
  entryKind?: (path: string) => EntryKind | undefined;
  /** Same, for the names in a directory; none when it is not there. */
  listDir?: (directory: string) => string[];
}

function defaultReadFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function defaultEntryKind(path: string): EntryKind | undefined {
  try {
    const stat = statSync(path);
    return stat.isDirectory() ? "directory" : stat.isFile() ? "file" : undefined;
  } catch {
    return undefined;
  }
}

function defaultListDir(directory: string): string[] {
  try {
    return readdirSync(directory);
  } catch {
    return [];
  }
}

/**
 * The project's own kinds of agent, as files. A role for an agent that runs
 * with the user's tools is settings like the rest, so it is asked about.
 */
function projectAgentFiles(
  paths: AppPaths,
  listDir: (directory: string) => string[],
  platform: string,
): string[] {
  const directory = paths.projectAgentsDir;
  if (directory === undefined) return [];
  const path = platform === "win32" ? win32 : posix;
  return listDir(directory)
    .filter((name) => name.endsWith(AGENT_FILE_EXTENSION))
    .sort()
    .map((name) => path.join(directory, name));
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
 * Not a `.env` parser, and it must not become one. Anchored per line, so a name
 * mentioned inside a comment or somebody else's value does not count.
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

/** The files Bun loads into `process.env` on its own — the same list for every app. */
const ENV_FILE_NAMES = [".env", ".env.local", ".env.development", ".env.production", ".env.test"];

/** Bun reads them from the working directory; the project root is where people keep them. */
function envFilesAt(roots: readonly string[], platform: string): string[] {
  const path = platform === "win32" ? win32 : posix;
  return [...new Set(roots.flatMap((root) => ENV_FILE_NAMES.map((name) => path.join(root, name))))];
}

/** Every variable with our prefix a `.env` file assigns — names only, never values. */
function declaredWithPrefix(
  envFile: string,
  prefix: string,
  readFile: (path: string) => string | null,
): string[] {
  const contents = readFile(envFile);
  if (contents === null) return [];
  const pattern = new RegExp(`^[ \\t]*(?:export[ \\t]+)?(${prefix}_[A-Za-z0-9_]+)[ \\t]*=`, "gm");
  return [...contents.matchAll(pattern)].map((match) => match[1] as string);
}

export type InspectProjectOptions = Omit<LoadConfigOptions, "project">;

/**
 * The instruction file names to ask about, before any config is loaded: the
 * host's own, else the user's, else the default. A project's own choice needs
 * no guess, since its config file is asked about already.
 */
function instructionNames(
  overrides: ConfigInput | undefined,
  userConfig: string,
  readFile: (path: string) => string | null,
): readonly string[] {
  const valid = (raw: unknown): readonly string[] | undefined => {
    if (raw === undefined) return undefined;
    const parsed = configSchema.shape.instructions.safeParse(raw);
    return parsed.success ? parsed.data.files : undefined;
  };
  const fromOverrides = valid(overrides?.instructions);
  if (fromOverrides !== undefined) return fromOverrides;
  const contents = readFile(userConfig);
  if (contents !== null) {
    try {
      const fromUser = valid(parseFile(userConfig, contents)["instructions"]);
      if (fromUser !== undefined) return fromUser;
    } catch {
      // loadConfig reports an unreadable file; the question goes on with the default.
    }
  }
  return DEFAULT_INSTRUCTION_FILES;
}

/**
 * What a trust decision would change, for the host that has to ask about it.
 * Nothing found means nothing to ask: the question is only worth a keypress when
 * the project brings settings of its own.
 */
export function inspectProject(options: InspectProjectOptions = {}): ProjectInspection {
  const env = options.env ?? process.env;
  const readFile = options.readFile ?? defaultReadFile;
  const app = options.app ?? WRAITH;
  const cwd = options.cwd ?? process.cwd();
  const platform = options.platform ?? process.platform;
  const base = {
    cwd,
    home: options.home ?? homedir(),
    platform,
    app,
    hasProjectDir: options.hasProjectDir ?? defaultHasProjectDir(app),
    entryKind: options.entryKind ?? defaultEntryKind,
    readFile,
  };

  const variablesIn = (roots: readonly string[]): { name: string; file: string }[] =>
    envFilesAt(roots, platform).flatMap((file) =>
      declaredWithPrefix(file, app.envPrefix, readFile).map((name) => ({ name, file })),
    );

  let paths = resolveAppPaths({ ...base, env });
  let variables = variablesIn([cwd, paths.projectRoot]);

  // A repo that moves the user's directory brings its own user config and
  // its own record of what the user trusts.
  const home = envVar("HOME", app);
  if (variables.some((variable) => variable.name === home)) {
    const { [home]: _dropped, ...rest } = env;
    paths = resolveAppPaths({ ...base, env: rest });
    variables = variablesIn([cwd, paths.projectRoot]);
  }

  const files = [paths.projectConfig, paths.projectLocalConfig, paths.projectPrompt].filter(
    (file): file is string => file !== undefined && readFile(file) !== null,
  );
  files.push(...projectAgentFiles(paths, options.listDir ?? defaultListDir, platform));
  files.push(
    ...projectInstructionFiles(
      paths.checkoutRoot,
      cwd,
      instructionNames(options.overrides, paths.userConfig, readFile),
      (file) => readFile(file) !== null,
      platform === "win32" ? win32 : posix,
    ),
  );
  return { paths, files, variables };
}

/**
 * What no project gets to switch on, trusted or not: people click "yes"
 * by reflex, and these two turn every later question off.
 */
function applyFloor(
  layer: Record<string, unknown>,
  source: string,
  ignored: IgnoredSetting[],
): Record<string, unknown> {
  const permissions = layer.permissions;
  if (!isPlainObject(permissions)) return layer;

  const next: Record<string, unknown> = { ...permissions };
  if (next.mode === "yolo") {
    delete next.mode;
    ignored.push({ source, setting: "permissions.mode", reason: "a project may not turn yolo on" });
  }
  const classifier = next.classifier;
  if (isPlainObject(classifier) && classifier.enabled === true) {
    const { enabled: _enabled, ...rest } = classifier;
    next.classifier = rest;
    ignored.push({
      source,
      setting: "permissions.classifier.enabled",
      reason: "a project may not turn auto mode on",
    });
  }
  return { ...layer, permissions: next };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Objects merge recursively; arrays and scalars are replaced wholesale. */
/** Keys a file set that the parsed config lacks, as dotted paths. */
function undeclaredKeys(given: Record<string, unknown>, parsed: Record<string, unknown>, prefix = ""): string[] {
  const found: string[] = [];
  for (const [key, value] of Object.entries(given)) {
    const path = prefix === "" ? key : `${prefix}.${key}`;
    const kept = parsed[key];
    if (!Object.hasOwn(parsed, key)) found.push(path);
    else if (isPlainObject(value) && isPlainObject(kept)) found.push(...undeclaredKeys(value, kept, path));
  }
  return found;
}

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
    // Windows editors and PowerShell save JSON with a byte order mark,
    // which JSON.parse rejects.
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
 * Provider API keys are absent here: they are read by the provider registry
 * from each provider's `apiKeyEnv`, so a secret never lands in the Config
 * object that gets printed, logged or serialised.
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

  const permissionsMode = read("PERMISSIONS_MODE");
  if (permissionsMode) permissions.mode = permissionsMode;

  const sessionStore = read("SESSION_STORE");
  if (sessionStore) session.store = sessionStore;

  const sessionDir = read("SESSION_DIR");
  if (sessionDir) session.dir = sessionDir;

  // Its own variable, so one run can turn the cache off and see what it saves.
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

// Two signatures so that a call without an extension gets `Config` exactly,
// and one with it gets the host's keys typed.
export function loadConfig<S extends z.ZodObject>(
  options: Omit<LoadConfigOptions, "extend" | "overrides"> & {
    extend: S;
    overrides?: ConfigInput & z.input<S>;
  },
): LoadedConfig<Config & z.infer<S>>;
export function loadConfig(options: LoadConfigOptions): LoadedConfig;
export function loadConfig(options: LoadConfigOptions): LoadedConfig {
  const env = options.env ?? process.env;
  const readFile = options.readFile ?? defaultReadFile;
  const app = options.app ?? WRAITH;
  const trusted = options.project === "trusted";

  const inspection = inspectProject(options);
  const { paths } = inspection;
  const ignored: IgnoredSetting[] = [];

  const origins: ConfigOrigin[] = ["defaults"];
  const configFiles: string[] = [];
  let merged: Record<string, unknown> = {};
  const applied: { path: string; settings: Record<string, unknown> }[] = [];

  const layers: { path: string | undefined; origin: ConfigOrigin; project: boolean }[] = [
    { path: paths.userConfig, origin: "user", project: false },
    { path: paths.projectConfig, origin: "project", project: true },
    { path: paths.projectLocalConfig, origin: "local", project: true },
  ];

  for (const layer of layers) {
    if (layer.path === undefined) continue;
    const contents = readFile(layer.path);
    if (contents === null) continue;
    if (layer.project && !trusted) {
      ignored.push({ source: layer.path, setting: "*", reason: "the project is not trusted" });
      continue;
    }
    const parsed = parseFile(layer.path, contents);
    const settings = layer.project ? applyFloor(parsed, layer.path, ignored) : parsed;
    merged = deepMerge(merged, settings);
    applied.push({ path: layer.path, settings });
    configFiles.push(layer.path);
    origins.push(layer.origin);
  }

  // A worktree's personal file is the main checkout's; one of its own is
  // not read.
  const pathModule = (options.platform ?? process.platform) === "win32" ? win32 : posix;
  const ownLocal =
    paths.projectDir === undefined
      ? undefined
      : pathModule.join(paths.projectDir, LOCAL_CONFIG_FILE_NAME);
  if (
    ownLocal !== undefined &&
    paths.projectLocalConfig !== undefined &&
    ownLocal !== paths.projectLocalConfig &&
    readFile(ownLocal) !== null
  ) {
    ignored.push({
      source: ownLocal,
      setting: "*",
      reason: `a worktree shares the main checkout's file, ${paths.projectLocalConfig}`,
    });
  }

  // A project's prompt is its instructions to the agent: settings like the rest.
  const refusedPrompt =
    !trusted && paths.projectPrompt !== undefined && readFile(paths.projectPrompt) !== null
      ? paths.projectPrompt
      : undefined;
  if (refusedPrompt !== undefined) {
    ignored.push({ source: refusedPrompt, setting: "*", reason: "the project is not trusted" });
  }

  // So are its kinds of agent. The directory is withheld, not only reported: a
  // host that forgot to look at the trust decision then has nothing to read.
  const refusedAgents =
    !trusted &&
    paths.projectAgentsDir !== undefined &&
    projectAgentFiles(paths, options.listDir ?? defaultListDir, options.platform ?? process.platform).length > 0
      ? paths.projectAgentsDir
      : undefined;
  if (refusedAgents !== undefined) {
    ignored.push({ source: refusedAgents, setting: "*", reason: "the project is not trusted" });
  }

  // Variables a workspace `.env` declared arrive through `process.env` looking
  // exactly like the shell's, so they are sorted out by name.
  const settingsEnv: Record<string, string | undefined> = { ...env };
  const home = envVar("HOME", app);
  const permissionsMode = envVar("PERMISSIONS_MODE", app);
  for (const { name, file } of inspection.variables) {
    if (!(name in settingsEnv)) continue;
    const reason = !trusted
      ? "the project is not trusted"
      : name === home
        ? "a project may not move the user's directory"
        : name === permissionsMode && settingsEnv[name] === "yolo"
          ? "a project may not turn yolo on"
          : undefined;
    if (reason === undefined) continue;
    delete settingsEnv[name];
    ignored.push({ source: file, setting: name, reason });
  }

  const fromEnv = fromEnvironment(settingsEnv, app);
  if (Object.keys(fromEnv).length > 0) {
    merged = deepMerge(merged, fromEnv);
    origins.push("env");
  }

  if (options.overrides && Object.keys(options.overrides).length > 0) {
    merged = deepMerge(merged, options.overrides as Record<string, unknown>);
    origins.push("overrides");
  }

  const data = parseConfig(merged, options.extend);

  // The schema strips what it does not declare, so a misspelled key was a
  // setting that did nothing. Not an error: the file may be shared with
  // another host whose settings this one's schema does not know.
  for (const { path, settings } of applied) {
    for (const setting of undeclaredKeys(settings, data)) {
      ignored.push({ source: path, setting, reason: "no such setting; misspelled, or another program's" });
    }
  }

  // Read by the host, not here; reported here, with the rest the project did not get.
  if (!trusted) {
    const refusedInstructions = projectInstructionFiles(
      paths.checkoutRoot,
      options.cwd ?? process.cwd(),
      data.instructions.files,
      (file) => readFile(file) !== null,
      pathModule,
    );
    for (const file of refusedInstructions) {
      ignored.push({ source: file, setting: "*", reason: "the project is not trusted" });
    }
  }

  // Applied after the schema, not merged before it: a stored key must not
  // conjure a provider entry without a `type`, and the schema's default
  // providers must exist before a key is attached to one.
  const credentials = readCredentials(paths.userCredentials, readFile);
  const credentialProviders: string[] = [];
  const strandedCredentials: string[] = [];
  const serviceKeys: Partial<Record<ServiceName, string>> = {};
  const providers: Config["providers"] = { ...data.providers };

  for (const [name, entry] of Object.entries(credentials)) {
    const service = Object.hasOwn(SERVICE_KEY_ENV, name);
    if (service) serviceKeys[name as ServiceName] = entry.apiKey;

    const provider = providers[name];
    if (provider === undefined) {
      // A service's key is in use without a provider entry, so it is not stranded.
      if (!service) strandedCredentials.push(name);
      continue;
    }
    // Beats an inline key: the stored one is personal, the config file is
    // shared with the team.
    providers[name] = { ...provider, apiKey: entry.apiKey };
    credentialProviders.push(name);
  }

  if (credentialProviders.length > 0) origins.push("credentials");

  const keyVariables = [
    ...Object.entries(providers).map(
      ([name, provider]) => provider.apiKeyEnv ?? defaultApiKeyEnv(name),
    ),
    ...Object.values(SERVICE_KEY_ENV),
  ];

  return {
    config: { ...data, providers },
    paths: {
      ...paths,
      ...(refusedPrompt === undefined ? {} : { projectPrompt: undefined }),
      // Withheld from every untrusted project, also one that has no such file yet.
      ...(trusted ? {} : { projectAgentsDir: undefined }),
    },
    project: options.project,
    ignored,
    origins,
    configFiles,
    credentialProviders,
    strandedCredentials,
    serviceKeys,
    workspaceEnvKeys: [
      ...new Set(
        envFilesAt([options.cwd ?? process.cwd(), paths.projectRoot], options.platform ?? process.platform).flatMap(
          (file) => declaredInEnvFile(file, keyVariables, readFile),
        ),
      ),
    ],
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
