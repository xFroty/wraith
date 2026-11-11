import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";

/**
 * The bytes of a file the user pasted the path of, which is how a terminal
 * pastes a dragged file. `apps/tui` may not touch the disk. Anywhere on disk:
 * the user named it, not the model.
 */
export async function readPastedFile(cwd: string, path: string): Promise<Uint8Array | undefined> {
  const absolute = resolve(cwd, path);
  try {
    if (!(await stat(absolute)).isFile()) return undefined;
    return await readFile(absolute);
  } catch {
    return undefined;
  }
}
