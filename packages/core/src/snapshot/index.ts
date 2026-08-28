import type { ModelInfo } from "../providers/capabilities";
import type { CapabilityIndex } from "../providers/models-dev";
import data from "./data.json";

/**
 * The model catalog baked in at build time — the floor under the file cache
 * (§M6).
 *
 * Three decisions are load-bearing here and none of them is obvious.
 *
 * **It is a module, not a file.** `import x from "./y" with { type: "file" }`
 * would hand back a path needing `Bun.file()` or `node:fs`, and both are
 * forbidden in the core (§4). A JSON import breaks no layering rule and works
 * under Bun, under Node and under a bundler.
 *
 * **It is its own export subpath**, not something `models-dev.ts` imports.
 * Whoever does not import it does not pay for it — tree-shaking by
 * construction rather than by hope. The CLI imports it and passes it in through
 * `createModelsDevCapabilities({ snapshot })`; a serverless host can do the
 * same, which a copy sealed inside a binary would never have allowed.
 *
 * **The data file is generated into the artifact, not committed.** What is
 * committed is the empty stub, so a checkout type-checks and behaves exactly as
 * it did before this existed. A snapshot that rotted in git would be worse than
 * none: it can only ever *add* knowledge, and stale knowledge added silently is
 * the one way this subsystem can hurt.
 */

interface SnapshotFile {
  /** ISO date the build fetched it. Empty in the committed stub. */
  fetchedAt: string;
  byModel: Record<string, ModelInfo>;
}

// Through `unknown` deliberately: the committed stub and a generated file of a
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
