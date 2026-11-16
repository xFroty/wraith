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
 * A library host never calls this: it builds a Config object itself.
 */

export interface PathEnvironment {
  cwd: string;
  home: string;
  platform: string;
  env: Record<string, string | undefined>;
  /**
   * Which product these paths belong to. Defaults to `WRAITH`, which uses
   * `.wraith` and `WRAITH_HOME`.
   */
  app?: AppIdentity;
  /**
   * Whether this directory holds a project directory.
   *
   * Absent means "look in cwd only".
   */
  hasProjectDir?: (directory: string) => boolean;
  /**
   * What sits at a path, and what a small file says; together they find the
   * git checkout around cwd and its repository. Absent, git is never asked.
   */
  entryKind?: (path: string) => EntryKind | undefined;
  readFile?: (path: string) => string | null;
}

export type EntryKind = "file" | "directory";

export interface AppPaths {
  /**
   * `<project root>/.wraith` — per project, shared with the team. Absent, with
   * the three files in it, when that directory is the user's own.
   */
  projectDir: string | undefined;
  projectConfig: string | undefined;
  /**
   * Personal overrides, git-ignored. A linked worktree has no copy of its own:
   * this is the main checkout's file there.
   */
  projectLocalConfig: string | undefined;
  projectPrompt: string | undefined;
  /**
   * Where a project keeps kinds of agent of its own, one file each. Absent as
   * the rest are, and also from a project that was loaded untrusted.
   */
  projectAgentsDir: string | undefined;
  /**
   * Directory holding `.wraith`: the nearest at or above cwd, never above the
   * git checkout. Without one, the checkout's root; outside git, cwd.
   */
  projectRoot: string;
  /**
   * The git checkout around cwd: a repository's working tree, or one linked
   * worktree of it. `projectRoot` outside git.
   */
  checkoutRoot: string;
  /**
   * The repository's main checkout. Sessions and trust are keyed by it, so
   * every subdirectory and every worktree shares them.
   */
  repoRoot: string;
  /** This checkout's own git directory, where its `HEAD` lives. Absent outside git. */
  gitDir: string | undefined;
  /**
   * The project's `.env`, if it has one. We never parse it — we look for
   * variable *names*, to report a key sitting where the agent can read it.
   */
  projectEnvFile: string;

  /** `~/.wraith` — everything this user owns, in one findable place. */
  userDir: string;
  userConfig: string;
  userPrompt: string;
  /** The user's own kinds of agent, one file each. */
  userAgentsDir: string;
  /** Provider API keys. Never inside the project — the agent reads that. */
  userCredentials: string;
  /** One file per signed-in provider; apart from keys because tokens rotate. */
  userOAuthDir: string;

  /** `~/.wraith/projects` — one directory per project worked on. */
  projectsDir: string;
  /** This project's directory; sessions live inside it. */
  projectDataDir: string;
  projectSessionsDir: string;
  cacheDir: string;
}

const MAX_SLUG_LENGTH = 120;

/** Not ours and not branded: the runtime's convention, the same for every app. */
const ENV_FILE_NAME = ".env";

/** Kinds of agent written as files, in the project's directory and in the user's. */
const AGENTS_DIR_NAME = "agents";

/** What such a file is called: `<name>.md`. */
export const AGENT_FILE_EXTENSION = ".md";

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
 * Every character a path separator could be becomes a dash. Long paths are
 * truncated and closed with a hash of the original: nested projects on Windows
 * would otherwise walk into the path length limit.
 */
export function projectSlug(cwd: string): string {
  // One dash per replaced character, not per run: collapsing them would make
  // `H:\proj` and `H:proj` share a directory.
  const flattened = cwd.replace(/[^A-Za-z0-9._-]/g, "-");
  if (flattened.length <= MAX_SLUG_LENGTH) return flattened;
  return `${flattened.slice(0, MAX_SLUG_LENGTH - 9)}-${shortHash(cwd)}`;
}

type PathModule = typeof win32 | typeof posix;

/**
 * The nearest directory at or above `cwd` that holds a project directory.
 *
 * The walk stops at `ceiling`, the git checkout's root, and returns it when
 * nothing is found; without a ceiling it returns `cwd`. Without the walk, an
 * agent started from a subdirectory misses the team's configuration and files
 * its sessions under the subdirectory's slug.
 */
export function findProjectRoot(
  cwd: string,
  path: PathModule,
  hasProjectDir?: (directory: string) => boolean,
  ceiling?: string,
): string {
  if (hasProjectDir === undefined) return ceiling ?? cwd;

  let directory = path.resolve(cwd);
  for (;;) {
    if (hasProjectDir(directory)) return directory;
    if (directory === ceiling) return ceiling;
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

/** Where a session is started: a checkout, and the repository it belongs to. */
export type SessionPlace = Pick<AppPaths, "checkoutRoot" | "repoRoot">;

/** What a new session's header says about where it was started. */
export function checkoutMeta(place: SessionPlace): { checkout: string } {
  return { checkout: place.checkoutRoot };
}

/**
 * Whether a listed session was started in this checkout.
 *
 * Worktrees share one session directory, so "continue the last one" has to
 * ask. A session with no recorded checkout belongs to the main checkout.
 */
export function inCheckout(
  session: { checkout?: string },
  place: SessionPlace,
  platform: string = process.platform,
): boolean {
  return samePath(session.checkout ?? place.repoRoot, place.checkoutRoot, platform);
}

const GIT_ENTRY = ".git";
const GITDIR_PREFIX = "gitdir:";

interface Checkout {
  /** The directory holding `.git`. */
  root: string;
  /** Absent when `.git` is a file nobody could make sense of. */
  gitDir: string | undefined;
  /** `root` itself, unless this is a linked worktree that proves where it came from. */
  repoRoot: string;
}

/** Where a `gitdir: <path>` file points, resolved against the directory holding it. */
function gitdirTarget(
  file: string,
  path: PathModule,
  readFile: (path: string) => string | null,
): string | undefined {
  const text = readFile(file)?.trim();
  if (text === undefined || !text.startsWith(GITDIR_PREFIX)) return undefined;
  const target = text.slice(GITDIR_PREFIX.length).trim();
  return target === "" ? undefined : path.resolve(path.dirname(file), target);
}

/**
 * The main checkout a linked worktree belongs to — on proof only. An unpacked
 * archive can ship a `.git` file aimed at a repository the user trusts; what it
 * cannot forge is the pointer back, inside that repository's own `.git`.
 */
function mainCheckout(
  root: string,
  gitDir: string,
  path: PathModule,
  environment: PathEnvironment & Required<Pick<PathEnvironment, "entryKind" | "readFile">>,
): string | undefined {
  const { platform, entryKind, readFile } = environment;
  const worktrees = path.dirname(gitDir);
  const commonDir = path.dirname(worktrees);
  if (path.basename(worktrees) !== "worktrees" || path.basename(commonDir) !== GIT_ENTRY) {
    return undefined;
  }

  const declared = readFile(path.join(gitDir, "commondir"))?.trim();
  if (!declared || !samePath(path.resolve(gitDir, declared), commonDir, platform)) return undefined;

  const back = readFile(path.join(gitDir, "gitdir"))?.trim();
  if (!back || !samePath(path.resolve(gitDir, back), path.join(root, GIT_ENTRY), platform)) {
    return undefined;
  }

  // The main checkout has to really hold that directory, not merely be named by it.
  if (entryKind(path.join(commonDir, "HEAD")) !== "file") return undefined;
  return path.dirname(commonDir);
}

/**
 * The git checkout around `cwd`, read from the files git leaves — no process.
 *
 * A `.git` directory is an ordinary checkout; a `.git` file is a linked
 * worktree (or a submodule, which stays its own repository).
 */
function findCheckout(environment: PathEnvironment, path: PathModule): Checkout | undefined {
  const { entryKind, readFile } = environment;
  if (entryKind === undefined) return undefined;

  let directory = path.resolve(environment.cwd);
  for (;;) {
    const dotGit = path.join(directory, GIT_ENTRY);
    const kind = entryKind(dotGit);
    // A `.git` directory with no HEAD is debris, not a repository: keep walking.
    if (kind === "directory" && entryKind(path.join(dotGit, "HEAD")) === "file") {
      return { root: directory, gitDir: dotGit, repoRoot: directory };
    }
    if (kind === "file") {
      const gitDir = readFile === undefined ? undefined : gitdirTarget(dotGit, path, readFile);
      const main =
        gitDir === undefined || readFile === undefined
          ? undefined
          : mainCheckout(directory, gitDir, path, { ...environment, entryKind, readFile });
      return { root: directory, gitDir, repoRoot: main ?? directory };
    }
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

export function resolveAppPaths(environment: PathEnvironment): AppPaths {
  const path = environment.platform === "win32" ? win32 : posix;
  const app = environment.app ?? WRAITH;
  const projectDirName = app.projectDirName;

  // One root for everything this user owns.
  const userDir =
    environment.env[envVar("HOME", app)] ?? path.join(environment.home, projectDirName);

  /**
   * The personal directory is not a project: without this guard the walk
   * upwards finds `~/.wraith`, and every repository under home silently
   * shares its config and session directory. The name has to come from the
   * identity, not a constant: a constant guards nothing for another product.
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

  // A repository rooted at the home directory would gather every folder under
  // it into one project.
  const isHome = (directory: string): boolean =>
    samePath(directory, environment.home, environment.platform);
  const found = findCheckout(environment, path);
  const checkout = found === undefined || isHome(found.root) ? undefined : found;

  const projectRoot = findProjectRoot(environment.cwd, path, isProjectRoot, checkout?.root);
  const checkoutRoot = checkout?.root ?? projectRoot;
  const repoRoot =
    checkout === undefined || isHome(checkout.repoRoot) ? checkoutRoot : checkout.repoRoot;

  // The walk skips the personal directory, but its fallback to cwd lands on it
  // when started from the home directory; that is no project, not a second copy.
  const candidate = path.join(projectRoot, projectDirName);
  const projectDir = personal.some((dir) => samePath(dir, candidate, environment.platform))
    ? undefined
    : candidate;
  const inProject = (name: string): string | undefined =>
    projectDir === undefined ? undefined : path.join(projectDir, name);
  // One file per repository, read and written: a copy per worktree would drift
  // at the first `config set`.
  const localDir =
    projectDir === undefined || samePath(repoRoot, checkoutRoot, environment.platform)
      ? projectDir
      : path.join(repoRoot, path.relative(checkoutRoot, projectRoot), projectDirName);
  const projectsDir = path.join(userDir, "projects");
  const projectDataDir = path.join(projectsDir, projectSlug(repoRoot));

  return {
    projectRoot,
    checkoutRoot,
    repoRoot,
    gitDir: checkout?.gitDir,
    projectDir,
    projectConfig: inProject(CONFIG_FILE_NAME),
    projectLocalConfig:
      localDir === undefined ? undefined : path.join(localDir, LOCAL_CONFIG_FILE_NAME),
    projectPrompt: inProject(PROMPT_FILE_NAME),
    projectAgentsDir: inProject(AGENTS_DIR_NAME),
    projectEnvFile: path.join(projectRoot, ENV_FILE_NAME),

    userDir,
    userConfig: path.join(userDir, CONFIG_FILE_NAME),
    userPrompt: path.join(userDir, PROMPT_FILE_NAME),
    userAgentsDir: path.join(userDir, AGENTS_DIR_NAME),
    userCredentials: path.join(userDir, CREDENTIALS_FILE_NAME),
    userOAuthDir: path.join(userDir, "oauth"),

    projectsDir,
    projectDataDir,
    projectSessionsDir: path.join(projectDataDir, "sessions"),
    cacheDir: path.join(userDir, "cache"),
  };
}
