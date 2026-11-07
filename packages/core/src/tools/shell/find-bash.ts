import { access } from "node:fs/promises";
import { win32 } from "node:path";
import { runProcess } from "../bin";

/**
 * Where Git Bash is on Windows, asked before `PATH`.
 *
 * Git for Windows installs `bash.exe` but leaves it off `PATH` unless the user
 * ticks an option, and where WSL is enabled `PATH` answers with WSL's launcher
 * instead. The location comes from `git --exec-path`, not from a list of
 * directories or environment variables.
 */

export interface FindBashDeps {
  /** Runs `git --exec-path` and returns stdout, or null when git is absent. */
  execPath: () => Promise<string | null>;
  exists: (path: string) => Promise<boolean>;
}

/**
 * `…/mingw64/libexec/git-core` → `…/bin/bash.exe`.
 *
 * Three levels up from the exec path is the installation root on every Git for
 * Windows build.
 */
export function bashPathFromExecPath(execPath: string): string {
  // Git for Windows prints a Windows path; the host's own rules would take `C:/` for relative.
  const root = win32.resolve(execPath.trim(), "..", "..", "..");
  return win32.join(root, "bin", "bash.exe");
}

export const defaultFindBashDeps: FindBashDeps = {
  execPath: async () => {
    try {
      const result = await runProcess({
        command: "git",
        args: ["--exec-path"],
        // Git is asked about itself, so the directory is irrelevant; the port
        // requires one, and the process's own is used.
        cwd: ".",
        timeoutMs: 5_000,
        maxOutputBytes: 4_096,
      });
      return result.code === 0 && result.stdout.trim() !== "" ? result.stdout : null;
    } catch {
      // No git either. Nothing more to try; the caller reports the original.
      return null;
    }
  },
  exists: async (path) => {
    try {
      await access(path);
      return true;
    } catch {
      return false;
    }
  },
};

/**
 * Resolved once per process.
 *
 * The promise itself is cached rather than its value: two tool calls running at
 * the same time would otherwise both shell out to git.
 */
let pending: Promise<string | null> | undefined;

export function findBash(deps: FindBashDeps = defaultFindBashDeps): Promise<string | null> {
  pending ??= (async () => {
    const execPath = await deps.execPath();
    if (execPath === null) return null;

    const candidate = bashPathFromExecPath(execPath);
    return (await deps.exists(candidate)) ? candidate : null;
  })();

  return pending;
}

/** Test seam. Nothing in the product calls this. */
export function resetFoundBash(): void {
  pending = undefined;
}

/**
 * Which bash this environment has, checked by running it.
 *
 * The tool discovers this lazily and only when something fails; `doctor` asks
 * up front instead. The order is the tool's: configuration, then git on Windows
 * only, then PATH. Two orders that drift apart would make `doctor` describe a
 * lookup nobody performs.
 */
export type BashStatus =
  | { mode: "configured"; path: string }
  | { mode: "path"; path: string }
  | { mode: "git"; path: string }
  | { mode: "missing"; tried: string[] };

export interface CheckBashDeps {
  /** Runs `<path> --version`; false when it cannot be executed at all. */
  probe: (path: string) => Promise<boolean>;
  find: () => Promise<string | null>;
  platform: NodeJS.Platform;
}

export const defaultCheckBashDeps: CheckBashDeps = {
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
  find: () => findBash(),
  platform: process.platform,
};

export async function checkBash(
  configured?: string,
  deps: CheckBashDeps = defaultCheckBashDeps,
): Promise<BashStatus> {
  const tried: string[] = [];

  // Configuration wins and is not silently replaced: a wrong path the user
  // wrote is something they need told, not something to route around.
  if (configured !== undefined) {
    return (await deps.probe(configured))
      ? { mode: "configured", path: configured }
      : { mode: "missing", tried: [configured] };
  }

  if (deps.platform === "win32") {
    const found = await deps.find();
    if (found !== null && (await deps.probe(found))) return { mode: "git", path: found };
    tried.push("git --exec-path");
  }

  if (await deps.probe("bash")) return { mode: "path", path: "bash" };
  tried.push("bash (PATH)");

  return { mode: "missing", tried };
}

export function describeBash(status: BashStatus): string {
  switch (status.mode) {
    case "configured":
      return `${status.path} (tools.bashPath)`;
    case "path":
      return `${status.path} (from PATH)`;
    case "git":
      return `${status.path} (git --exec-path)`;
    default:
      return `not found — tried ${status.tried.join(", ")}`;
  }
}
