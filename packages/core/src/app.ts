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

export function envVar(name: string): string {
  return `${ENV_PREFIX}_${name}`;
}
