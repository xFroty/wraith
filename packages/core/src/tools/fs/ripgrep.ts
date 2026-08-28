import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runProcess } from "../bin";

/**
 * Where ripgrep is, and whether it is really there (§7.1.1).
 *
 * Sealing a copy of `rg` into the binary is the easy half of this and, on its
 * own, worse than not doing it: `with { type: "file" }` hands back a path in a
 * virtual filesystem that `spawn` cannot execute, so the copy has to be
 * unpacked onto a real disk first — with the whole family of failures that
 * brings. Comparable tools have collected reports of a bundled `rg` unpacked
 * with mode 644, of stale vendor paths after a migration, and of an ignored
 * override; the common thread is that **every one of those failures is
 * silent**. Nobody sees an error, search just returns nothing.
 *
 * So the copy ships with four things, never on its own:
 *
 *   1. a fallback to `rg` on PATH when unpacking does not work out,
 *   2. `tools.ripgrepPath`, which wins over everything,
 *   3. a retry on EAGAIN/ETXTBSY, because a freshly written executable is
 *      sometimes still held — by an antivirus on Windows, or by our own
 *      descriptor,
 *   4. a status readable without running a search, which is what `doctor`
 *      prints (§8.2.5).
 *
 * The shape of that status is written down rather than left to each caller,
 * because the tool and `doctor` inventing two of them is the same illness as
 * two places computing the same list of usage fields (M4.5).
 */

/**
 * A ripgrep we intend to run. Split out from the status because resolution
 * cannot produce "missing": failing to unpack means falling through to PATH,
 * and whether PATH has one is not known until something is spawned.
 */
export type RipgrepLocation =
  | { mode: "bundled"; path: string; version: string }
  | { mode: "path"; path: string }
  | { mode: "configured"; path: string };

export type RipgrepStatus = RipgrepLocation | { mode: "missing"; tried: string[] };

/** The name we spawn when PATH is expected to resolve it. */
export const RIPGREP_COMMAND = "rg";

export interface BundledRipgrep {
  /** Path handed over by the asset import — inside the binary, not on disk. */
  path: string;
  /** Names the unpacked file, so a new release never overwrites a running one. */
  version: string;
}

export interface RipgrepOptions {
  /** `tools.ripgrepPath`. Wins over everything, like `bashPath` (§7.2.1). */
  configured?: string;
  /** The copy compiled in, when there is one. */
  bundled?: BundledRipgrep;
  /** `~/.wraith/cache`; the unpacked copy lands in `bin/` beneath it. */
  cacheDir?: string;
}

export interface RipgrepDeps {
  platform: string;
  /** True when the path holds a usable, non-empty file. */
  exists: (path: string) => Promise<boolean>;
  /** Copies the bundled file onto a real disk and makes it executable. */
  unpack: (from: string, to: string) => Promise<void>;
  /** Runs `<path> --version`; false when it cannot be executed at all. */
  probe: (path: string) => Promise<boolean>;
}

/** Where an unpacked copy lives, given the user's cache directory. */
export function unpackedRipgrepPath(
  cacheDir: string,
  version: string,
  platform: string,
): string {
  const suffix = platform === "win32" ? ".exe" : "";
  // The version is in the name on purpose: replacing a file that another
  // process may have open fails on Windows and is worse than harmless on POSIX.
  return join(cacheDir, "bin", `rg-${version}${suffix}`);
}

async function unpackDefault(from: string, to: string): Promise<void> {
  await mkdir(dirname(to), { recursive: true });

  // Written aside and moved into place: two agents starting at once must not
  // leave a third one spawning a half-copied executable.
  const temporary = `${to}.${String(process.pid)}.tmp`;
  try {
    // Read-then-write rather than `copyFile`, and this is measured, not
    // preference: the source is usually inside a compiled binary's virtual
    // filesystem, where `copyFile` fails with ENOENT while `readFile` returns
    // the bytes. With `copyFile` the unpack failed on every start, the PATH
    // fallback quietly took over, and `doctor` reported ripgrep as coming from
    // PATH on a binary that was carrying its own — which is the exact shape of
    // failure §7.1.1 exists to prevent, found by running the binary rather than
    // by any test.
    await writeFile(temporary, await readFile(from));
    // 755, not 644. Someone else's bug tracker says which one you get wrong.
    await chmod(temporary, 0o755).catch(() => undefined);
    await rename(temporary, to);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    // Lost a race rather than failed: the file is there, which is all we wanted.
    if (!(await fileExists(to))) throw error;
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    return (await stat(path)).size > 0;
  } catch {
    return false;
  }
}

export const defaultRipgrepDeps: RipgrepDeps = {
  platform: process.platform,
  exists: fileExists,
  unpack: unpackDefault,
  probe: async (path) => {
    try {
      const result = await runProcess({
        command: path,
        args: ["--version"],
        cwd: ".",
        timeoutMs: 5_000,
        maxOutputBytes: 4_096,
      });
      return result.code === 0;
    } catch {
      return false;
    }
  },
};

/**
 * Which ripgrep this process will use — the plan, without proving it runs.
 *
 * Deliberately cheap, because it sits in front of every search: proving it
 * would cost a second process per run to answer a question the first spawn
 * answers anyway. `doctor` pays that price instead (`checkRipgrep`).
 *
 * Never returns `missing`: not finding a copy to unpack means falling through
 * to PATH, and whether PATH has one is not known until something is spawned.
 */
export async function resolveRipgrep(
  options: RipgrepOptions = {},
  deps: RipgrepDeps = defaultRipgrepDeps,
): Promise<RipgrepLocation> {
  if (options.configured !== undefined) {
    return { mode: "configured", path: options.configured };
  }

  const { bundled, cacheDir } = options;
  if (bundled !== undefined && cacheDir !== undefined) {
    const target = unpackedRipgrepPath(cacheDir, bundled.version, deps.platform);
    try {
      if (!(await deps.exists(target))) await deps.unpack(bundled.path, target);
      return { mode: "bundled", path: target, version: bundled.version };
    } catch {
      // A copy that will not unpack is a reason to try the system's ripgrep,
      // not a reason to have no search at all. This is point 1 of the four.
    }
  }

  return { mode: "path", path: RIPGREP_COMMAND };
}

/**
 * The same resolution, then proof — for `doctor`, which exists to say what is
 * actually there rather than what was configured.
 *
 * Each candidate that fails to run is recorded and the next one tried, so a
 * `missing` answer carries the list of places we looked. `tools.ripgrepPath` is
 * still first, but a configured path that cannot run is reported rather than
 * quietly replaced: the tool itself does not fall back from it either.
 */
export async function checkRipgrep(
  options: RipgrepOptions = {},
  deps: RipgrepDeps = defaultRipgrepDeps,
): Promise<RipgrepStatus> {
  const tried: string[] = [];

  const planned = await resolveRipgrep(options, deps);
  if (await deps.probe(planned.path)) return planned;
  tried.push(planned.path);

  // Only the bundled copy has somewhere left to fall; a configured path is the
  // user's explicit answer and PATH was already the last resort.
  if (planned.mode === "bundled" && (await deps.probe(RIPGREP_COMMAND))) {
    return { mode: "path", path: RIPGREP_COMMAND };
  }
  if (planned.mode === "bundled") tried.push(RIPGREP_COMMAND);

  return { mode: "missing", tried };
}

/**
 * A freshly unpacked executable is sometimes still held — by an antivirus on
 * Windows, or by the descriptor that just wrote it. It clears in milliseconds,
 * and without this the first search after an upgrade fails for a reason nobody
 * could reconstruct later. The vendor whose bug tracker taught us the rest of
 * this file has a telemetry counter named after exactly this retry.
 *
 * Only the codes that pass on their own are retried; a missing binary or a
 * permission problem is a real answer and gets no second chance.
 */
const TRANSIENT_SPAWN_CODES = new Set(["EAGAIN", "ETXTBSY", "EBUSY"]);
const SPAWN_ATTEMPTS = 3;
const RETRY_DELAY_MS = 50;

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

export async function withSpawnRetry<T>(
  run: () => Promise<T>,
  delayMs: number = RETRY_DELAY_MS,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (attempt >= SPAWN_ATTEMPTS || code === undefined || !TRANSIENT_SPAWN_CODES.has(code)) {
        throw error;
      }
      await sleep(delayMs * attempt);
    }
  }
}

/** Human-readable one-liner, shared by `doctor` and any other front end. */
export function describeRipgrep(status: RipgrepStatus): string {
  switch (status.mode) {
    case "bundled":
      return `bundled ${status.version} · ${status.path}`;
    case "configured":
      return `${status.path} (tools.ripgrepPath)`;
    case "path":
      return `${status.path} (from PATH)`;
    default:
      return `not found — tried ${status.tried.join(", ")}`;
  }
}
