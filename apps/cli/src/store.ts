import {
  type AppPaths,
  type Config,
  type SessionStore,
  createFileSessionStore,
  createMemorySessionStore,
} from "@wraith-ai/core";

/**
 * Chooses the session store the CLI uses.
 *
 * This is the one place that names the file implementation, so nothing on a
 * portable import path drags a filesystem in behind it.
 */
export function openSessionStore(config: Config, paths: AppPaths): SessionStore {
  if (config.session.store === "memory") return createMemorySessionStore();
  return createFileSessionStore({ dir: config.session.dir ?? paths.projectSessionsDir });
}

/** Where the sessions of the current project live, for messages to the user. */
export function sessionDirOf(config: Config, paths: AppPaths): string {
  return config.session.dir ?? paths.projectSessionsDir;
}
