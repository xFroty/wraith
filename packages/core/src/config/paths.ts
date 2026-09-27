import { posix, win32 } from "node:path";
import {
  CONFIG_FILE_NAME,
  CREDENTIALS_FILE_NAME,
  LOCAL_CONFIG_FILE_NAME,
  PROMPT_FILE_NAME,
  WRAITH,
  type AppIdentity,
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
   * Which product these paths belong to (§5.15). Defaults to this one, so an
   * existing caller sees `.wraith` and `WRAITH_HOME` exactly as before.
   */
  app?: AppIdentity;
  /**
   * Whether this directory holds a project directory. A port rather than an
   * `fs` call, so resolving Windows paths on Linux stays possible in tests.
   *
   * Absent means "look in cwd only", which is what a host without a disk wants.
   */
  hasProjectDir?: (directory: string) => boolean;
}

export interface AppPaths {
  /**
   * `<project root>/.wraith` — per project, shared with the team. Absent, with
   * the three files in it, when that directory is the user's own: started from
   * the home directory there is no project (§5.10).
   */
  projectDir: string | undefined;
  projectConfig: string | undefined;
  /** Personal overrides, git-ignored. */
  projectLocalConfig: string | undefined;
  projectPrompt: string | undefined;
  /** Directory holding `.wraith`: cwd, or the nearest ancestor that has one. */
  projectRoot: string;
  /**
   * The project's `.env`, if it has one. We never parse it (§5.14) — we look
   * for variable *names*, to report a key sitting where the agent can read it.
   */
  projectEnvFile: string;

  /** `~/.wraith` — everything this user owns, in one findable place. */
  userDir: string;
  userConfig: string;
  userPrompt: string;
  /** Provider API keys. Never inside the project — the agent reads that (§5.14). */
  userCredentials: string;
  /** One file per signed-in provider; apart from keys because tokens rotate (§5.17). */
  userOAuthDir: string;

  /** `~/.wraith/projects` — one directory per project worked on. */
  projectsDir: string;
  /** This project's directory; sessions and, later, memory live inside it. */
  projectDataDir: string;
  projectSessionsDir: string;
  cacheDir: string;
}

const MAX_SLUG_LENGTH = 120;

/** Not ours and not branded: the runtime's convention, the same for every app. */
const ENV_FILE_NAME = ".env";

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

/** Windows paths differ only by case; everywhere else they do not. */
function samePath(left: string, right: string, platform: string): boolean {
  const path = platform === "win32" ? win32 : posix;
  const a = path.resolve(left);
  const b = path.resolve(right);
  return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function resolveAppPaths(environment: PathEnvironment): AppPaths {
  const path = environment.platform === "win32" ? win32 : posix;
  const app = environment.app ?? WRAITH;
  const projectDirName = app.projectDirName;

  // One root for everything this user owns. Splitting config from data along
  // platform conventions is more correct and less findable, and a log nobody
  // finds is a log nobody reads (§5.10).
  const userDir =
    environment.env[envVar("HOME", app)] ?? path.join(environment.home, projectDirName);

  /**
   * The personal directory is not a project, however much it looks like one.
   *
   * Without this the walk upwards finds `~/.wraith` and calls the home
   * directory the project root — so every repository living under it, which on
   * Windows is most of them, silently shares one config and one session
   * directory. The symptom is subtle enough to survive a long time: everything
   * works, just against the wrong project.
   *
   * The name has to come from the identity, not from a constant: a product
   * called `.forge` guarded against `.wraith` would guard against nothing at
   * all, and would fail the same silent way (§5.15).
   */
  const personal = [userDir, path.join(environment.home, projectDirName)];
  const probe = environment.hasProjectDir;
  const isProjectRoot =
    probe === undefined
      ? undefined
      : (directory: string): boolean => {
          const candidate = path.join(directory, projectDirName);
          if (personal.some((dir) => samePath(dir, candidate, environment.platform))) return false;
          return probe(directory);
        };

  const projectRoot = findProjectRoot(environment.cwd, path, isProjectRoot);
  // The walk skips the personal directory, but its fallback to cwd lands on it
  // when started from the home directory; that is no project, not a second copy.
  const candidate = path.join(projectRoot, projectDirName);
  const projectDir = personal.some((dir) => samePath(dir, candidate, environment.platform))
    ? undefined
    : candidate;
  const inProject = (name: string): string | undefined =>
    projectDir === undefined ? undefined : path.join(projectDir, name);
  const projectsDir = path.join(userDir, "projects");
  const projectDataDir = path.join(projectsDir, projectSlug(projectRoot));

  return {
    projectRoot,
    projectDir,
    projectConfig: inProject(CONFIG_FILE_NAME),
    projectLocalConfig: inProject(LOCAL_CONFIG_FILE_NAME),
    projectPrompt: inProject(PROMPT_FILE_NAME),
    projectEnvFile: path.join(projectRoot, ENV_FILE_NAME),

    userDir,
    userConfig: path.join(userDir, CONFIG_FILE_NAME),
    userPrompt: path.join(userDir, PROMPT_FILE_NAME),
    userCredentials: path.join(userDir, CREDENTIALS_FILE_NAME),
    userOAuthDir: path.join(userDir, "oauth"),

    projectsDir,
    projectDataDir,
    projectSessionsDir: path.join(projectDataDir, "sessions"),
    cacheDir: path.join(userDir, "cache"),
  };
}
