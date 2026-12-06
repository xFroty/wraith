import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BUNDLED_TABLES } from "../packages/core/src/providers/catalog-view";
import { parseCapabilityIndex, parseModelIndex } from "../packages/core/src/providers/models-dev";

/**
 * The model catalog that ships inside a build: the binary's and the npm
 * packages' alike, so the two cannot carry different floors.
 *
 * **The snapshot is generated, never committed.** A catalog rotting in git is
 * worse than none, and a build without a network must not fail over a floor
 * that is optional by design.
 */

const repoRoot = resolve(import.meta.dir, "..");
const snapshotDir = join(repoRoot, "packages", "core", "src", "snapshot");
const snapshotFile = join(snapshotDir, "data.json");
const MODELS_ENDPOINT = "https://models.dev/models.json";
const PROVIDERS_ENDPOINT = "https://models.dev/api.json";

/** The tables the built-in provider types read, each to a file of its own. */
const tables = [...new Set(Object.values(BUNDLED_TABLES))].sort();
const tableFile = (table: string): string => join(snapshotDir, "tables", `${table}.json`);

/**
 * What the files hold when nobody is building. Held as constants, not read
 * off disk first: a build started after an interrupted one would otherwise
 * "restore" the previous build's catalog into the source tree.
 */
const SNAPSHOT_STUB = `{
  "fetchedAt": "",
  "byModel": {}
}
`;
const TABLE_STUB = "{}\n";

async function fetchJson(url: string): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${url}: status ${String(response.status)}`);
  return response.json();
}

/**
 * `models.json` is the by-model view, a tenth of the provider-keyed one,
 * projected by the same `parseModelIndex` the runtime uses. The
 * provider-keyed one gives only the bundled tables, through the same
 * `parseCapabilityIndex` as the CLI's refresh: a model's id and window differ
 * between a vendor and a gateway, so a table cannot be derived from the
 * by-model view. A second projection here would drift, invisibly: a snapshot
 * only applies when there is nothing to check it against.
 */
export async function writeSnapshot(log: (message: string) => void): Promise<boolean> {
  try {
    // Both fetched before anything is written: a half-written snapshot would
    // give a constructor a table with no by-model floor, or the reverse.
    const [models, providers] = await Promise.all([fetchJson(MODELS_ENDPOINT), fetchJson(PROVIDERS_ENDPOINT)]);
    const index = parseModelIndex(models);
    const count = Object.keys(index.byModel).length;
    if (count === 0) throw new Error("no models in the payload");
    const byProvider = parseCapabilityIndex(providers, tables).byProvider;
    const missing = tables.filter((table) => Object.keys(byProvider[table] ?? {}).length === 0);
    if (missing.length > 0) throw new Error(`no models in the ${missing.join(", ")} table`);

    writeFileSync(
      snapshotFile,
      `${JSON.stringify({ fetchedAt: new Date().toISOString().slice(0, 10), byModel: index.byModel }, null, 2)}\n`,
      "utf8",
    );
    for (const table of tables) {
      writeFileSync(tableFile(table), `${JSON.stringify(byProvider[table], null, 2)}\n`, "utf8");
    }
    const rows = tables.map((table) => `${table} ${String(Object.keys(byProvider[table] ?? {}).length)}`);
    log(`snapshot: ${String(count)} models; tables: ${rows.join(", ")}`);
    return true;
  } catch (error) {
    // Optional by design: a machine without a network is a normal thing.
    restoreSnapshot();
    log(`snapshot: skipped (${error instanceof Error ? error.message : String(error)})`);
    return false;
  }
}

/** Puts the committed stubs back, whatever the build left there. */
export function restoreSnapshot(): void {
  writeFileSync(snapshotFile, SNAPSHOT_STUB, "utf8");
  for (const table of tables) writeFileSync(tableFile(table), TABLE_STUB, "utf8");
}
