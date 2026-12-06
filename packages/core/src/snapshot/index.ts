import type { ModelInfo } from "../providers/capabilities";
import type { CapabilityIndex } from "../providers/models-dev";
import data from "./data.json";
import openai from "./tables/openai.json";
import openrouter from "./tables/openrouter.json";

/**
 * The model catalog baked in at build time, the floor under the file cache.
 *
 * A JSON module: a file import would yield a path that needs `Bun.file()` or
 * `node:fs`, which the core forbids. Its own export subpath, which
 * `models-dev.ts` does not import; the CLI passes it in through
 * `createModelsDevCapabilities({ snapshot })`.
 *
 * Two parts: `byModel`, every model under its canonical id, and the tables
 * of the built-in provider types, one file each, keyed the way each backend
 * names its models. A provider's constructor reads only its own table file.
 *
 * Generated at build time, not committed: the committed stubs keep a checkout
 * type-checking and behave as with no snapshot. A stale committed snapshot
 * can only add knowledge; added silently, it is how this can hurt.
 */

interface SnapshotFile {
  /** ISO date the build fetched it. Empty in the committed stub. */
  fetchedAt: string;
  byModel: Record<string, ModelInfo>;
}

// Through `unknown`: the committed stub and a generated file of a
// few thousand models have wildly different inferred literal types, and a cast
// that only compiles for one of them would break the build that fills it in.
const file = data as unknown as SnapshotFile;
const tables = { openai, openrouter } as unknown as Record<string, Record<string, ModelInfo>>;

/** When the catalog was fetched, or "" when this build has no snapshot. */
export const SNAPSHOT_FETCHED_AT: string = file.fetchedAt;

export const snapshotIndex: CapabilityIndex = {
  byProvider: Object.fromEntries(Object.entries(tables).filter(([, rows]) => Object.keys(rows).length > 0)),
  byModel: file.byModel,
};

/** Absent rather than empty, so a caller can tell "no snapshot" from "no models". */
export function capabilitySnapshot(): CapabilityIndex | undefined {
  return Object.keys(file.byModel).length === 0 ? undefined : snapshotIndex;
}
