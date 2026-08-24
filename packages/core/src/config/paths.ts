import { posix, win32 } from "node:path";
import {
  APP_NAME,
  CONFIG_FILE_NAME,
  LOCAL_CONFIG_FILE_NAME,
  PROJECT_DIR_NAME,
  PROMPT_FILE_NAME,
} from "../app";

/**
 * Where the CLI and TUI look for their files.
 *
 * The environment is an argument instead of being read, so a test can resolve
 * Windows paths on Linux and vice versa.
 *
 * A library host never calls this: it builds a Config object itself. Reading
 * a home directory from a serverless function would make no sense.
 */

export interface PathEnvironment {
  cwd: string;
  home: string;
  platform: string;
  env: Record<string, string | undefined>;
}

export interface AppPaths {
  /** `<cwd>/.wraith` — per project, shared with the team. */
  projectDir: string;
  projectConfig: string;
  /** Personal overrides, git-ignored. */
  projectLocalConfig: string;
  projectPrompt: string;

  /** Per user, applies to every project. */
  userDir: string;
  userConfig: string;
  userPrompt: string;

  /** Sessions, caches — data rather than configuration. */
  dataDir: string;
  sessionsDir: string;
  /** Sessions of *this* project, so listing one repository never shows another. */
  projectSessionsDir: string;
  cacheDir: string;
}

const MAX_SLUG_LENGTH = 120;

/** FNV-1a. Eight hex characters is plenty to separate two truncated paths. */
function shortHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

/**
 * A directory name that says which project it belongs to.
 *
 * Every character a path separator could be becomes a dash, so
 * `H:\Projekty\AI-agent` reads as `H--Projekty-AI-agent` — recognisable at a
 * glance, which matters when someone goes looking for a session by hand. Long
 * paths are truncated and closed with a hash of the original: nested projects
 * on Windows would otherwise walk into the path length limit.
 */
export function projectSlug(cwd: string): string {
  // One dash per replaced character, not per run: collapsing them would make
  // `H:\proj` and `H:proj` share a directory.
  const flattened = cwd.replace(/[^A-Za-z0-9._-]/g, "-");
  if (flattened.length <= MAX_SLUG_LENGTH) return flattened;
  return `${flattened.slice(0, MAX_SLUG_LENGTH - 9)}-${shortHash(cwd)}`;
}

export function resolveAppPaths(environment: PathEnvironment): AppPaths {
  const windows = environment.platform === "win32";
  const path = windows ? win32 : posix;

  const projectDir = path.join(environment.cwd, PROJECT_DIR_NAME);

  const userDir = windows
    ? path.join(
        environment.env.APPDATA ?? path.join(environment.home, "AppData", "Roaming"),
        APP_NAME,
      )
    : path.join(
        environment.env.XDG_CONFIG_HOME ?? path.join(environment.home, ".config"),
        APP_NAME,
      );

  const dataDir = windows
    ? path.join(
        environment.env.LOCALAPPDATA ?? path.join(environment.home, "AppData", "Local"),
        APP_NAME,
      )
    : path.join(
        environment.env.XDG_DATA_HOME ?? path.join(environment.home, ".local", "share"),
        APP_NAME,
      );

  return {
    projectDir,
    projectConfig: path.join(projectDir, CONFIG_FILE_NAME),
    projectLocalConfig: path.join(projectDir, LOCAL_CONFIG_FILE_NAME),
    projectPrompt: path.join(projectDir, PROMPT_FILE_NAME),

    userDir,
    userConfig: path.join(userDir, CONFIG_FILE_NAME),
    userPrompt: path.join(userDir, PROMPT_FILE_NAME),

    dataDir,
    sessionsDir: path.join(dataDir, "sessions"),
    projectSessionsDir: path.join(dataDir, "sessions", projectSlug(environment.cwd)),
    cacheDir: path.join(dataDir, "cache"),
  };
}
