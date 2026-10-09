import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
  AgentError,
  APP_NAME,
  createProviderRegistry,
  defaultApiKeyEnv,
  redactConfig,
  withHostSettings,
} from "@wraith-ai/core";
import { hostSettings, loadHostConfig, setHostConfigValue } from "../host-config";
import { providerEnv, type Scope, trustReport, writeTrust } from "../trust";

/**
 * `wraith config show` answers "which settings is the agent actually running
 * with" — merged result, which layers contributed, and whether every provider
 * can find its key. Never the key itself.
 */

export function configShow(scope: Scope): string {
  const loaded = loadHostConfig(scope);
  const { config, origins, configFiles, credentialProviders } = loaded;

  // The winning source comes from the registry rather than being worked out
  // again here. Until M6 this line carried its own copy of the order, and it
  // was the wrong one the moment the registry's order was reversed (§5.14).
  const registry = createProviderRegistry(config, { env: providerEnv(loaded) });
  const stored = new Set(credentialProviders);

  const keyStatus = Object.entries(config.providers).map(([name, provider]) => {
    const origin = registry.keyOrigin(name);
    const variable = origin.source === "sign-in" ? "-" : (provider.apiKeyEnv ?? defaultApiKeyEnv(name));
    const from =
      origin.source === "env"
        ? origin.variable
        : origin.source === "config"
          ? stored.has(name)
            ? "credentials.json"
            : "config file"
          : origin.source === "sign-in"
            ? `(signs in — ${APP_NAME} login ${name})`
            : "(not set)";
    return `  ${name.padEnd(16)} ${variable.padEnd(24)} ${from}`;
  });

  return [
    JSON.stringify(redactConfig(config), null, 2),
    "",
    `sources: ${origins.join(" < ")}`,
    "config files:",
    ...(configFiles.length === 0 ? ["  (none — using defaults)"] : configFiles.map((f) => `  ${f}`)),
    ...trustReport(loaded),
    "",
    "provider keys — which source wins, never the key itself:",
    ...keyStatus,
  ].join("\n");
}

/**
 * Every knob, written out with the value it already has.
 *
 * This is the answer to "how am I supposed to know what I can set". A schema is
 * only discoverable to someone reading the source, and the settings that matter
 * most are exactly the ones `optional()` leaves out of any dump of the defaults
 * — so those are described instead, in a key the loader ignores (§5.10.1).
 */
export async function configInit(scope: Scope, force: boolean): Promise<string> {
  const { paths } = loadHostConfig(scope);
  const target = paths.projectConfig;
  // Started from the home directory: a team file there would be the user's own
  // file, filled with a page of defaults (§M7.6, point 10).
  if (target === undefined) {
    throw new AgentError(
      "config/invalid",
      `${paths.projectRoot} is not a project: its settings directory is your own. Run this inside a repository, or use "${APP_NAME} config set" for a setting of your own.`,
      { details: { projectRoot: paths.projectRoot } },
    );
  }

  const contents = {
    "//": [
      `Written by "${APP_NAME} config init". Every setting below is at its default.`,
      "Delete anything you do not want to pin — omitted settings keep following the defaults.",
      "Optional settings, left out because they have no default:",
      '  defaultModel — a profile name or "provider:model"; the agent needs one to run',
      "  models.<name> — named profiles, e.g. { \"fast\": \"openrouter:openai/gpt-5-mini\" }",
      "  tools.allow — name globs; setting it hides every tool not listed",
      "  tools.bashPath — where bash is, if it is neither on PATH nor beside git",
      "  tools.ripgrepPath — where ripgrep is, if the bundled copy and PATH both fail",
      "  session.dir — overrides where this project's sessions are stored",
      "  providers.<name>.apiKeyEnv — which variable holds the key (default <NAME>_API_KEY)",
    ],
    ...withHostSettings(hostSettings).parse({}),
  };

  const body = `${JSON.stringify(contents, null, 2)}\n`;
  await mkdir(dirname(target), { recursive: true });

  try {
    // "wx" rather than a read-then-write: two processes racing here would
    // otherwise both see no file and the second would erase the first.
    await writeFile(target, body, { encoding: "utf8", flag: force ? "w" : "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return `${target} already exists. Pass --force to overwrite it.`;
    }
    throw error;
  }

  // The user just wrote this file, so there is nobody to protect them from.
  writeTrust(paths.userDir, paths.repoRoot, "trusted");

  return [`Wrote ${target}.`, `Run "${APP_NAME} config show" to see the merged result.`].join("\n");
}

export interface ConfigSetOptions extends Scope {
  /** Write to `~/.wraith/config.json` instead of this project's personal layer. */
  user?: boolean;
  /** Remove the key rather than setting it. */
  unset?: boolean;
}

/**
 * `wraith config set <path> <value>` — one setting, from the command line.
 *
 * First consumer of `setConfigValue` (§5.10.2), and deliberately a command
 * rather than a TUI screen: `/model` will depend on the same function, and a
 * mechanism that can only be exercised through Ink is a mechanism whose tests
 * are about Ink.
 */
export async function configSet(
  path: string | undefined,
  raw: string | undefined,
  options: ConfigSetOptions,
): Promise<string> {
  if (path === undefined || path === "") {
    return [
      `Usage: ${APP_NAME} config set <path> <value>`,
      `       ${APP_NAME} config set <path> --unset`,
      "",
      "Examples:",
      `  ${APP_NAME} config set defaultModel openrouter:openai/gpt-5`,
      `  ${APP_NAME} config set permissions.classifier.enabled true`,
      `  ${APP_NAME} config set limits.maxSteps 40`,
    ].join("\n");
  }

  const unset = options.unset === true;
  if (!unset && raw === undefined) {
    return `Nothing to set. Pass a value, or --unset to remove "${path}".`;
  }

  const { paths } = loadHostConfig({ cwd: options.cwd, project: options.project });
  const written = await setHostConfigValue(paths, {
    path,
    value: unset ? undefined : parseValue(raw ?? ""),
    ...(options.user === true ? { layer: "user" as const } : {}),
  });

  // Which file changed, always: writing to the layer the user did not mean is
  // silent, and reads as "the setting did not save" (§5.10.2, rule 3).
  return unset
    ? `Removed ${path} from ${written}.`
    : `Set ${path} in ${written}.`;
}

/**
 * JSON first, plain string when that fails.
 *
 * `true` is a boolean, `"true"` is the word, `3` is a number. Without this the
 * schema rejects the file at the *next* start — long after the command that
 * wrote it is out of sight (§5.16, decision 6).
 */
export function parseValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export function configPath(scope: Scope): string {
  const { paths, configFiles } = loadHostConfig(scope);

  return [
    "project:",
    `  root         ${paths.projectRoot}`,
    // Said only when it differs: it is why a worktree's sessions sit under another path's name.
    ...(paths.repoRoot === paths.projectRoot ? [] : [`  repository   ${paths.repoRoot}`]),
    ...(paths.projectConfig === undefined
      ? ["  (not a project: its settings directory is your own)"]
      : [
          `  config       ${paths.projectConfig}`,
          `  local        ${paths.projectLocalConfig ?? ""}`,
          `  prompt       ${paths.projectPrompt ?? ""}`,
        ]),
    "user:",
    `  home         ${paths.userDir}`,
    `  config       ${paths.userConfig}`,
    `  prompt       ${paths.userPrompt}`,
    `  credentials  ${paths.userCredentials}`,
    "data:",
    `  projects     ${paths.projectsDir}`,
    `  sessions     ${paths.projectSessionsDir}`,
    `  cache        ${paths.cacheDir}`,
    "",
    `in use: ${configFiles.length === 0 ? "(none — using defaults)" : configFiles.join(", ")}`,
  ].join("\n");
}
