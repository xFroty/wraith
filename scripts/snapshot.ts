import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseModelIndex } from "../packages/core/src/providers/models-dev";

/**
 * The model catalog that ships inside a build: the binary's and the npm
 * packages' alike, so the two cannot carry different floors.
 *
 * **The snapshot is generated, never committed.** A catalog rotting in git is
 * worse than none, and a build without a network must not fail over a floor
 * that is optional by design.
 */

const repoRoot = resolve(import.meta.dir, "..");
const snapshotFile = join(repoRoot, "packages", "core", "src", "snapshot", "data.json");
const MODELS_ENDPOINT = "https://models.dev/models.json";

/**
 * What the file holds when nobody is building. Held as a constant, not read
 * off disk first: a build started after an interrupted one would otherwise
 * "restore" the previous build's catalog into the source tree.
 */
const SNAPSHOT_STUB = `{
  "fetchedAt": "",
  "byModel": {}
}
`;

/**
 * `models.json` is the by-model view — 289 KB against the 4.3 MB of the
 * provider-keyed one — projected by the same `parseModelIndex` the runtime
 * uses. A second projection here would drift from it, invisibly: a snapshot
 * only applies when there is nothing to check it against.
 */
export async function writeSnapshot(log: (message: string) => void): Promise<boolean> {
  try {
    const response = await fetch(MODELS_ENDPOINT, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`status ${String(response.status)}`);

    const index = parseModelIndex(await response.json());
    const models = Object.keys(index.byModel).length;
    if (models === 0) throw new Error("no models in the payload");

    writeFileSync(
      snapshotFile,
      `${JSON.stringify({ fetchedAt: new Date().toISOString().slice(0, 10), byModel: index.byModel }, null, 2)}\n`,
      "utf8",
    );
    log(`snapshot: ${String(models)} models`);
    return true;
  } catch (error) {
    // Optional by design: a machine without a network is a normal thing.
    log(`snapshot: skipped (${error instanceof Error ? error.message : String(error)})`);
    return false;
  }
}

/** Puts the committed stub back, whatever the build left there. */
export function restoreSnapshot(): void {
  writeFileSync(snapshotFile, SNAPSHOT_STUB, "utf8");
}
