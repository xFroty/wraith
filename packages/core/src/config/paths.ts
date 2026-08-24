import { posix, win32 } from "node:path";
import {
  CONFIG_FILE_NAME,
  LOCAL_CONFIG_FILE_NAME,
  PROJECT_DIR_NAME,
  PROMPT_FILE_NAME,
  envVar,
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
  /**
   * Whether this directory holds a project directory. A port rather than an
   * `fs` call, so resolving Windows paths on Linux stays possible in tests.
   *
   * Absent means "look in cwd only", which is what a host without a disk wants.
   */
  hasProjectDir?: (directory: string) => boolean;
}

export interface AppPaths {
  /** `<project root>/.wraith` — per project, shared with the team. */
  projectDir: string;
  projectConfig: string;
  /** Personal overrides, git-ignored. */
  projectLocalConfig: string;
  projectPrompt: string;
  /** Directory holding `.wraith`: cwd, or the nearest ancestor that has one. */
  projectRoot: string;

  /** `~/.wraith` — everything this user owns, in one findable place. */
  userDir: string;
  userConfig: string;
  userPrompt: string;

  /** `~/.wraith/projects` — one directory per project worked on. */
  projectsDir: string;
  /** This project's directory; sessions and, later, memory live inside it. */
  projectDataDir: string;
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

/**
 * The nearest directory at or above `cwd` that holds a project directory.
 *
 * Without this, an agent started from `packages/core` would silently miss the
 * team's configuration and file its sessions under the subdirectory's slug.
 * Falls back to `cwd`, which is also what happens when no probe is supplied.
 */
export function findProjectRoot(
  cwd: string,
  path: typeof win32 | typeof posix,
  hasProjectDir?: (directory: string) => boolean,
): string {
  if (hasProjectDir === undefined) return cwd;

  let directory = path.resolve(cwd);
  for (;;) {
    if (hasProjectDir(directory)) return directory;
    const parent = path.dirname(directory);
    if (parent === directory) return cwd;
    directory = parent;
  }
}

export function resolveAppPaths(environment: PathEnvironment): AppPaths {
  const path = environment.platform === "win32" ? win32 : posix;

  const projectRoot = findProjectRoot(environment.cwd, path, environment.hasProjectDir);
  const projectDir = path.join(projectRoot, PROJECT_DIR_NAME);

  // One root for everything this user owns. Splitting config from data along
  // platform conventions is more correct and less findable, and a log nobody
  // finds is a log nobody reads (§5.10).
  const userDir = environment.env[envVar("HOME")] ?? path.join(environment.home, PROJECT_DIR_NAME);
  const projectsDir = path.join(userDir, "projects");
  const projectDataDir = path.join(projectsDir, projectSlug(projectRoot));

  return {
    projectRoot,
    projectDir,
    projectConfig: path.join(projectDir, CONFIG_FILE_NAME),
    projectLocalConfig: path.join(projectDir, LOCAL_CONFIG_FILE_NAME),
    projectPrompt: path.join(projectDir, PROMPT_FILE_NAME),

    userDir,
    userConfig: path.join(userDir, CONFIG_FILE_NAME),
    userPrompt: path.join(userDir, PROMPT_FILE_NAME),

    projectsDir,
    projectDataDir,
    projectSessionsDir: path.join(projectDataDir, "sessions"),
    cacheDir: path.join(userDir, "cache"),
  };
}
