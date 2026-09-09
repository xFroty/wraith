import { readdir } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";

/**
 * Paths under the workspace matching a prefix, for the TUI's `@` menu — here
 * rather than in `apps/tui`, which may not touch the disk (§4).
 */

/** Noise in every repository, and the two directories nobody completes into. */
const SKIPPED = new Set([".git", "node_modules"]);
const LIMIT = 50;

export async function completePath(cwd: string, prefix: string): Promise<string[]> {
  const cut = prefix.lastIndexOf("/");
  const directory = cut === -1 ? "" : prefix.slice(0, cut + 1);
  const partial = (cut === -1 ? prefix : prefix.slice(cut + 1)).toLowerCase();

  const target = resolve(cwd, directory);
  // `@../../etc/passwd` completes to nothing: the menu offers the workspace.
  const inside = relative(cwd, target);
  if (inside.startsWith("..") || isAbsolute(inside)) return [];

  let entries;
  try {
    entries = await readdir(target, { withFileTypes: true });
  } catch {
    return [];
  }

  return entries
    .filter((entry) => !SKIPPED.has(entry.name))
    .filter((entry) =>
      partial === ""
        ? !entry.name.startsWith(".")
        : entry.name.toLowerCase().startsWith(partial),
    )
    .sort((left, right) => {
      const byKind = Number(right.isDirectory()) - Number(left.isDirectory());
      return byKind !== 0 ? byKind : left.name.localeCompare(right.name);
    })
    .slice(0, LIMIT)
    .map((entry) => `${directory}${entry.name}${entry.isDirectory() ? "/" : ""}`);
}
