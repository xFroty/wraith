import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";

/**
 * A real directory for tool tests.
 *
 * File tools are tested against a real filesystem, not a mock: the bugs worth
 * catching there are the ones a mock agrees with — path separators, missing
 * parents, encodings.
 */

export interface TempDir {
  readonly path: string;
  /** Writes a file, creating parents. Keys are posix-style relative paths. */
  write(files: Record<string, string>): void;
  file(relative: string): string;
  cleanup(): void;
}

export function makeTempDir(prefix = "wraith-test-"): TempDir {
  const path = mkdtempSync(join(tmpdir(), prefix));

  const file = (relative: string): string => join(path, ...relative.split("/"));

  return {
    path,
    file,
    write(files) {
      for (const [relative, contents] of Object.entries(files)) {
        const target = file(relative);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, contents, "utf8");
      }
    },
    cleanup() {
      rmSync(path, { recursive: true, force: true });
    },
  };
}

/** Posix spelling of a path inside the temp dir, for asserting on results. */
export function posixPath(path: string): string {
  return path.split(sep).join("/");
}
