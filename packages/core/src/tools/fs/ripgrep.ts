import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runProcess } from "../bin";

/**
 * The bundled copy of `rg` is unpacked to disk first, since `spawn` cannot run
 * a path inside the binary. Failures are silent, so four things go with it:
 *
 *   1. a fallback to `rg` on PATH when unpacking fails,
 *   2. `tools.ripgrepPath`, which wins over everything,
 *   3. a retry on EAGAIN/ETXTBSY, for an executable that is still held,
 *   4. one status type, readable without a search, which `doctor` prints.
 */

/**
 * A ripgrep we intend to run. Resolution cannot produce `missing`: whether PATH
 * has one is known only once something is spawned.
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
  /** `tools.ripgrepPath`. Wins over everything, like `bashPath`. */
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
  // The version is in the name: replacing a file that another process may
  // have open fails on Windows and is worse than harmless on POSIX.
  return join(cacheDir, "bin", `rg-${version}${suffix}`);
}

async function unpackDefault(from: string, to: string): Promise<void> {
  await mkdir(dirname(to), { recursive: true });

  // Written aside and moved into place: two agents starting at once must not
  // leave a third one spawning a half-copied executable.
  const temporary = `${to}.${String(process.pid)}.tmp`;
  try {
    // Read and write, not `copyFile`: the source is usually inside a compiled
    // binary's virtual filesystem, where `copyFile` fails with ENOENT.
    await writeFile(temporary, await readFile(from));
    // 755, not 644: the unpacked copy has to be executable.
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
 * Which ripgrep this process will use, without proving it runs. It spawns
 * nothing; `checkRipgrep` adds the proof.
 *
 * Never returns `missing`: a copy that will not unpack falls through to PATH,
 * and only a spawn shows whether PATH has one.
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
      // A copy that will not unpack falls through to `rg` on PATH.
    }
  }

  return { mode: "path", path: RIPGREP_COMMAND };
}

/**
 * The same resolution, then a probe of each candidate, for `doctor`.
 * `tools.ripgrepPath` is still first. A candidate that fails to run is recorded
 * and the next one tried; `missing` lists them in `tried`. A configured path is
 * reported, never replaced by PATH, here or in the tool.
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
 * Spawn errors that clear on their own, so they are retried. A freshly written
 * executable is sometimes still held, by an antivirus or the descriptor that
 * wrote it; without the retry, the first search after an upgrade can fail.
 * A missing binary or a permission problem is a real answer and is not retried.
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
