import { access } from "node:fs/promises";
import { join, resolve } from "node:path";
import { runProcess } from "../bin";

/**
 * Where bash is, when `PATH` does not know (§7.2.1).
 *
 * Git for Windows installs `bash.exe` but leaves it off `PATH` unless the user
 * ticks an option almost nobody ticks, so on Windows the tool would be dead for
 * most people. The way out is not a list of likely directories — that misses
 * anyone who installed Git somewhere unusual, and reading `%ProgramFiles%` in
 * `tools/` would break §4 anyway. Instead we ask git where it lives.
 *
 * Every dependency is injected, because the interesting branches are the ones
 * that need a Windows box with a broken PATH to reproduce otherwise.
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
 * Windows build. Kept as a pure function because it is the one piece of this
 * that is guesswork about someone else's layout, and guesswork deserves a test.
 */
export function bashPathFromExecPath(execPath: string): string {
  const root = resolve(execPath.trim(), "..", "..", "..");
  return join(root, "bin", "bash.exe");
}

export const defaultFindBashDeps: FindBashDeps = {
  execPath: async () => {
    try {
      const result = await runProcess({
        command: "git",
        args: ["--exec-path"],
        // Asking git about itself, so the working directory is irrelevant —
        // but the port requires one, and the process's own is the honest answer.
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
