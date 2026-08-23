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
  };
}
