import { join } from "node:path";
import { sessionSideDir, type AppPaths, type Config, type ExtraRoot } from "@wraith-ai/core";
import { sessionDirOf } from "./store";

/**
 * What one session may use outside the workspace (§5.18).
 *
 * Composed once and handed to the policy and to the registry alike: the two
 * have to agree, and a second place computing the same directories is how they
 * stop.
 */
export interface SessionRoots {
  roots: ExtraRoot[];
  /** Absent when the store has no directory to put results beside. */
  resultsDir?: string;
}

export function sessionRoots(config: Config, paths: AppPaths, sessionId: string): SessionRoots {
  if (config.session.store === "memory") return { roots: [] };

  // Beside the log, not in temp: the log names these files, and a session can
  // be resumed long after temp was cleaned.
  const resultsDir = join(sessionSideDir(sessionDirOf(config, paths), sessionId), "tool-results");
  return { roots: [{ path: resultsDir, access: "read" }], resultsDir };
}
