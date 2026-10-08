import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AppPaths } from "@wraith-ai/core";
import type { HostConfig } from "./host-config";

/**
 * Which frame `wraith chat` opens with, and what to do when it did not open.
 *
 * Ink resolves `alternateScreen` against `interactive` and `stdout.isTTY` and,
 * when it refuses, says nothing at all — no error, no return value. So whether
 * the fullscreen frame *can* start is a question to answer before rendering,
 * and whether it *did* is a question only the frame can answer afterwards.
 *
 * The counter is the part worth copying from Claude Code, including the shape
 * of its mistake: they kept re-entering fullscreen after every failed start
 * until v2.1.236, and the fix — count the failures, stop offering, and say
 * nothing until asked — is what `/tui` with no argument answers. An explicit
 * request always tries, and is never counted; theirs is `CLAUDE_CODE_NO_FLICKER=1`.
 */

export type FrameMode = "fullscreen" | "classic";

/** Two is enough to tell a broken terminal from a one-off. */
const GIVE_UP_AFTER = 2;

export interface FrameDecision {
  mode: FrameMode;
  /**
   * Why the classic frame is drawing when the settings asked for the other one.
   * Absent when the mode is simply what was asked for.
   */
  fallback?: string;
  /**
   * Whether this start should be counted against the fullscreen frame. False
   * for a mode the user named outright — punishing somebody for asking again
   * is how a fallback becomes permanent.
   */
  counted: boolean;
}

export interface FrameRequest {
  config: HostConfig;
  /** `--classic` and `--fullscreen`; both set is a contradiction the CLI rejects. */
  classic: boolean;
  fullscreen: boolean;
  /** False when stdout is a pipe or a file, where there is no screen to take. */
  interactive: boolean;
  /** Failed starts recorded for this version of this program. */
  failures: number;
}

export function decideFrame(request: FrameRequest): FrameDecision {
  if (request.classic) return { mode: "classic", counted: false };

  // Not a screen, so not a fullscreen frame — and saying so beats letting Ink
  // ignore the option quietly and leaving somebody to wonder why the viewport
  // never appears.
  if (!request.interactive) {
    return { mode: "classic", counted: false, fallback: "no terminal to take over" };
  }

  if (request.fullscreen) return { mode: "fullscreen", counted: false };

  if (request.config.tui.mode === "classic") return { mode: "classic", counted: false };

  if (request.failures >= GIVE_UP_AFTER) {
    return {
      mode: "classic",
      counted: false,
      fallback: `the fullscreen frame failed to start ${String(request.failures)} times, so this is the classic one; "--fullscreen" tries again`,
    };
  }

  return { mode: "fullscreen", counted: true };
}

/**
 * Failed starts, per version.
 *
 * Per version because the thing being counted is a bug, and a bug is fixed by
 * an upgrade — a counter that outlived the version that earned it would keep a
 * terminal on the classic frame forever.
 */
interface StartRecord {
  failures: number;
}

type StartFile = Record<string, StartRecord>;

export function frameStateFile(paths: AppPaths): string {
  return join(paths.cacheDir, "tui-starts.json");
}

export async function readFailures(paths: AppPaths, version: string): Promise<number> {
  try {
    const parsed: unknown = JSON.parse(await readFile(frameStateFile(paths), "utf8"));
    if (typeof parsed !== "object" || parsed === null) return 0;
    const record = (parsed as StartFile)[version];
    return typeof record?.failures === "number" && record.failures > 0 ? record.failures : 0;
  } catch {
    // No file, unreadable file, half-written file: none of them is a reason to
    // refuse to start a chat. The worst case is offering fullscreen once more.
    return 0;
  }
}

async function write(paths: AppPaths, version: string, failures: number): Promise<void> {
  const file = frameStateFile(paths);
  try {
    let existing: StartFile = {};
    try {
      const parsed: unknown = JSON.parse(await readFile(file, "utf8"));
      if (typeof parsed === "object" && parsed !== null) existing = parsed as StartFile;
    } catch {
      existing = {};
    }

    if (failures === 0) {
      delete existing[version];
    } else {
      existing[version] = { failures };
    }

    if (Object.keys(existing).length === 0) {
      await rm(file, { force: true });
      return;
    }

    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify(existing, null, 2)}\n`, "utf8");
  } catch {
    // Bookkeeping about the front end must never be the reason the front end
    // does not open.
  }
}

/** Called before the frame is drawn: the start is a failure until proven otherwise. */
export async function recordAttempt(
  paths: AppPaths,
  version: string,
  failures: number,
): Promise<void> {
  await write(paths, version, failures + 1);
}

/** Called once the frame has actually drawn, which is the proof. */
export async function recordSuccess(paths: AppPaths, version: string): Promise<void> {
  await write(paths, version, 0);
}
