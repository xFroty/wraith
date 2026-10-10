import type { ModelInfo } from "../providers/capabilities";
import type { CapabilityIndex } from "../providers/models-dev";
import data from "./data.json";

/**
 * The model catalog baked in at build time, the floor under the file cache.
 *
 * A JSON module: a file import would yield a path that needs `Bun.file()` or
 * `node:fs`, which the core forbids. Its own export subpath, which
 * `models-dev.ts` does not import; the CLI passes it in through
 * `createModelsDevCapabilities({ snapshot })`.
 *
 * Generated at build time, not committed: the committed stub keeps a checkout
 * type-checking and behaves as with no snapshot. A stale committed snapshot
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

/** When the catalog was fetched, or "" when this build has no snapshot. */
export const SNAPSHOT_FETCHED_AT: string = file.fetchedAt;

export const snapshotIndex: CapabilityIndex = { byProvider: {}, byModel: file.byModel };

/** Absent rather than empty, so a caller can tell "no snapshot" from "no models". */
export function capabilitySnapshot(): CapabilityIndex | undefined {
  return Object.keys(file.byModel).length === 0 ? undefined : snapshotIndex;
}
