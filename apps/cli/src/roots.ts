import { mkdirSync, rmdirSync, utimesSync } from "node:fs";
import { readdir, rm, rmdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import {
  APP_NAME,
  isInsideWorkspace,
  sessionSideDir,
  toPosix,
  type AppPaths,
  type Config,
  type ExtraRoot,
} from "@wraith-ai/core";
import { sessionDirOf } from "./store";

/**
 * What one session may use outside the workspace.
 *
 * Composed once and handed to both the policy and the registry, which must
 * agree. A second place computing the same directories would let them
 * disagree.
 */
export interface SessionRoots {
  roots: ExtraRoot[];
  /** Absent when the store has no directory to put results beside. */
  resultsDir?: string;
  /** Where the model keeps throwaway files. Named here, made by `touchScratchpad`. */
  scratchpad: string;
  /** Where background tasks write their live logs. Made by the first task that logs. */
  tasksDir: string;
}

/** `<temp>/wraith` — every project's scratch space, and what the sweep walks. */
export function scratchHome(temp: string = tmpdir()): string {
  return join(temp, APP_NAME);
}

/**
 * A root, with the name Git Bash gives it when it lies in the temp directory:
 * that is mounted at `/tmp`, so `pwd` there never prints a drive.
 */
function rootIn(temp: string, path: string, access: ExtraRoot["access"]): ExtraRoot {
  if (process.platform !== "win32" || !isInsideWorkspace(temp, path)) return { path, access };
  return { path, access, alias: `/tmp/${toPosix(relative(temp, path))}` };
}

export function sessionRoots(
  config: Config,
  paths: AppPaths,
  sessionId: string,
  temp: string = tmpdir(),
): SessionRoots {
  // In temp, not beside the log: nothing in the log names these files.
  const project = join(scratchHome(temp), basename(paths.projectDataDir));
  const scratchpad = join(sessionSideDir(project, sessionId), "scratchpad");
  // Beside the scratchpad: a live log is as throwaway as its process. Read-only,
  // so the model can follow a task with read_file and grep without being asked.
  const tasksDir = join(sessionSideDir(project, sessionId), "tasks");
  const roots = [rootIn(temp, scratchpad, "write"), rootIn(temp, tasksDir, "read")];

  if (config.session.store === "memory") return { roots, scratchpad, tasksDir };

  // Beside the log, not in temp: the log names these files, and a session can
  // be resumed long after temp was cleaned.
  const resultsDir = join(sessionSideDir(sessionDirOf(config, paths), sessionId), "tool-results");
  roots.push(rootIn(temp, resultsDir, "read"));
  return { roots, resultsDir, scratchpad, tasksDir };
}

/**
 * Makes the scratch directory and marks its session as used now.
 *
 * Called before a tool runs rather than when the session opens: `cd` into a
 * directory that is not there costs the model a turn, and a session nobody
 * worked in should leave nothing behind.
 */
export function touchScratchpad(scratchpad: string, now: Date = new Date()): void {
  try {
    mkdirSync(scratchpad, { recursive: true });
    utimesSync(dirname(scratchpad), now, now);
  } catch {
    // A tool that needs the directory says what is wrong with it.
  }
}

/** Takes an unused scratch directory away again. Anything in it keeps it. */
export function dropEmptyScratchpad(scratchpad: string): void {
  try {
    rmdirSync(scratchpad);
    rmdirSync(dirname(scratchpad));
    rmdirSync(dirname(dirname(scratchpad)));
  } catch {
    // Not empty, or never made.
  }
}

/** The same for the directory of task logs, once no task is left to write there. */
export function dropEmptyTasksDir(tasksDir: string): void {
  dropEmptyScratchpad(tasksDir);
}

const SCRATCH_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

async function directoriesIn(directory: string): Promise<string[]> {
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    // A link is not a directory here, so nothing outside is ever walked into.
    return entries.filter((entry) => entry.isDirectory()).map((entry) => join(directory, entry.name));
  } catch {
    return [];
  }
}

/**
 * Removes the scratch space of sessions that have not run a tool for a week.
 *
 * Nothing else would: Windows never empties its temp directory. Never throws —
 * it runs beside a start nobody should wait for.
 */
export async function sweepScratch(
  home: string = scratchHome(),
  now: number = Date.now(),
): Promise<void> {
  for (const project of await directoriesIn(home)) {
    for (const session of await directoriesIn(project)) {
      try {
        if (now - (await stat(session)).mtimeMs <= SCRATCH_MAX_AGE_MS) continue;
        await rm(session, { recursive: true, force: true });
      } catch {
        // Held open by somebody; the next start tries again.
      }
    }
    // Refused while a session is left in it.
    await rmdir(project).catch(() => undefined);
  }
}
