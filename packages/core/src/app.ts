/**
 * The one place the product name lives.
 *
 * Everything a user sees while working — the command, the directories, the
 * environment prefix — derives from here. The npm scope (@wraith-ai) is a
 * separate concern that belongs to distribution and appears only in
 * package.json files, so renaming one never drags the other along.
 */

export const APP_NAME = "wraith";

/** Prefix for this app's own environment variables. Provider keys use theirs. */
export const ENV_PREFIX = "WRAITH";

/** Per-project directory, checked in the working directory. */
export const PROJECT_DIR_NAME = `.${APP_NAME}`;

export const CONFIG_FILE_NAME = "config.json";
/** Personal overrides, expected to be git-ignored. */
export const LOCAL_CONFIG_FILE_NAME = "config.local.json";
/**
 * Provider API keys, in the user's directory only.
 *
 * A file of its own rather than a field in `config.json`, which is committed,
 * shared with the team and printed by `config show` (§5.14).
 */
export const CREDENTIALS_FILE_NAME = "credentials.json";
/** Optional override for the system prompt compiled into the binary. */
export const PROMPT_FILE_NAME = "prompt.md";

/**
 * The name an application built on this core wears on disk (§5.15).
 *
 * Everything here is branding, not behaviour: which directory holds a project's
 * settings, which prefix its environment variables carry, what the error
 * messages call the command. A different product built on `@wraith-ai/core`
 * cannot be asked to leave `.wraith` directories in its users' repositories.
 *
 * The file names *inside* the directory stay fixed. They are already namespaced
 * by the directory, so making them configurable would be knobs nobody asked for.
 */
export interface AppIdentity {
  /** What messages call the application. Its commands are never named here. */
  name: string;
  /** Per-project directory, looked for from the working directory upwards. */
  projectDirName: string;
  /** Prefix for the app's own variables. Provider keys use their own names. */
  envPrefix: string;
}

/**
 * Everything derives from the name, so the common case is one argument:
 * `defineApp({ name: "forge" })` gives `.forge` and `FORGE_*`.
 */
export function defineApp(identity: { name: string } & Partial<AppIdentity>): AppIdentity {
  return {
    projectDirName: `.${identity.name}`,
    envPrefix: identity.name.toUpperCase(),
    ...identity,
  };
}

/** This product. Every function taking an `AppIdentity` defaults to it. */
export const WRAITH: AppIdentity = {
  name: APP_NAME,
  projectDirName: PROJECT_DIR_NAME,
  envPrefix: ENV_PREFIX,
};

export function envVar(name: string, app: AppIdentity = WRAITH): string {
  return `${app.envPrefix}_${name}`;
}
