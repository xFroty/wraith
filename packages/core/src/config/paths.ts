import { posix, win32 } from "node:path";

/**
 * Path resolution takes the environment as an argument instead of reading it,
 * so a test can resolve Windows paths on Linux and vice versa.
 */

export interface PathEnvironment {
  cwd: string;
  home: string;
  platform: string;
  env: Record<string, string | undefined>;
}

export interface ConfigPaths {
  /** Per-project config, checked first. */
  project: string;
  /** Per-user fallback. */
  user: string;
  /** Where sessions and caches live. */
  data: string;
}

export const CONFIG_FILE_NAME = "agent.config.json";
const APP_DIR_NAME = "agent";

export function resolveConfigPaths(environment: PathEnvironment): ConfigPaths {
  const windows = environment.platform === "win32";
  const path = windows ? win32 : posix;

  const project = path.join(environment.cwd, CONFIG_FILE_NAME);

  if (windows) {
    const roaming =
      environment.env.APPDATA ?? path.join(environment.home, "AppData", "Roaming");
    const local =
      environment.env.LOCALAPPDATA ?? path.join(environment.home, "AppData", "Local");
    return {
      project,
      user: path.join(roaming, APP_DIR_NAME, CONFIG_FILE_NAME),
      data: path.join(local, APP_DIR_NAME),
    };
  }

  const configHome =
    environment.env.XDG_CONFIG_HOME ?? path.join(environment.home, ".config");
  const dataHome =
    environment.env.XDG_DATA_HOME ?? path.join(environment.home, ".local", "share");

  return {
    project,
    user: path.join(configHome, APP_DIR_NAME, CONFIG_FILE_NAME),
    data: path.join(dataHome, APP_DIR_NAME),
  };
}
