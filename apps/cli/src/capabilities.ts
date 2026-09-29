import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  type CapabilityCache,
  type Config,
  type ModelCapabilities,
  type ModelsDevCapabilities,
  createModelsDevCapabilities,
  permissiveCapabilities,
} from "@wraith-ai/core";
import { SNAPSHOT_FETCHED_AT, capabilitySnapshot } from "@wraith-ai/core/snapshot";

/**
 * The disk half of the capability catalog.
 *
 * The core knows how to fetch and project models.dev but owns no filesystem
 * (§5.10), so the adapter lives here — where a data directory is a sensible
 * thing to have. What the core guarantees is that a missing or damaged cache is
 * a miss and never a failed start; what this file adds is that two processes
 * writing at once cannot leave a third one with half a file.
 */

const LOCK_SUFFIX = ".lock";
/** A lock older than this belonged to a process that died holding it. */
const LOCK_STALE_MS = 30_000;
const RENAME_RETRIES = 5;

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Windows fails a rename with EPERM or EBUSY while an antivirus or an indexer
 * still has the target open. It is transient, and a handful of short retries is
 * the difference between a cache that updates and one that mysteriously does
 * not on one developer's machine.
 */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = errorCode(error);
      if (attempt >= RENAME_RETRIES || (code !== "EPERM" && code !== "EBUSY")) throw error;
      await sleep(10 * (attempt + 1));
    }
  }
}

/** Exclusive create as the lock; whoever makes the file owns the write. */
async function acquireLock(path: string): Promise<boolean> {
  const lockPath = `${path}${LOCK_SUFFIX}`;
  try {
    await (await open(lockPath, "wx")).close();
    return true;
  } catch (error) {
    if (errorCode(error) !== "EEXIST") return false;
  }

  // Someone holds it, or used to. A crash must not disable caching forever.
  try {
    const held = await readFile(lockPath, "utf8");
    const since = Number(held);
    if (Number.isFinite(since) && Date.now() - since < LOCK_STALE_MS) return false;
    await rm(lockPath, { force: true });
    await (await open(lockPath, "wx")).close();
    return true;
  } catch {
    return false;
  }
}

export function fileCapabilityCache(path: string): CapabilityCache {
  return {
    async read() {
      let text: string;
      try {
        text = await readFile(path, "utf8");
      } catch {
        return null;
      }

      // Parsed here as well as in the core, because this is the layer that can
      // do something about it: a file that will never parse again is deleted
      // rather than left to fail identically on every future start.
      try {
        JSON.parse(text);
        return text;
      } catch {
        await rm(path, { force: true }).catch(() => undefined);
        return null;
      }
    },

    async write(text) {
      await mkdir(dirname(path), { recursive: true });
      if (!(await acquireLock(path))) return;

      const temporary = `${path}.${String(process.pid)}.tmp`;
      try {
        await writeFile(`${path}${LOCK_SUFFIX}`, String(Date.now()), "utf8");
        // Written aside and moved into place, so a reader sees the old file or
        // the new one and never a partial one.
        await writeFile(temporary, text, "utf8");
        await renameWithRetry(temporary, path);
      } finally {
        await rm(temporary, { force: true }).catch(() => undefined);
        await rm(`${path}${LOCK_SUFFIX}`, { force: true }).catch(() => undefined);
      }
    },
  };
}

export function capabilityCachePath(cacheDir: string): string {
  return join(cacheDir, "models-dev.json");
}

export interface CatalogStatus {
  path: string;
  /** Epoch millis of the last successful fetch; absent when there is no cache. */
  fetchedAt?: number;
  models: number;
  /** ISO date the build baked one in, or "" when this build has none. */
  snapshot: string;
  snapshotModels: number;
}

/**
 * What `doctor` needs to know about the catalog without loading it (§8.2.5).
 *
 * A stale catalog is not a failure — the whole design says a missing one costs
 * nothing but a compaction that fires early — so this reports an age rather
 * than a verdict. The one thing worth seeing is a cache that has never been
 * written on a machine where the network is blocked.
 */
export async function catalogStatus(cacheDir: string): Promise<CatalogStatus> {
  const path = capabilityCachePath(cacheDir);
  const snapshot = capabilitySnapshot();
  const baked = {
    snapshot: SNAPSHOT_FETCHED_AT,
    snapshotModels: Object.keys(snapshot?.byModel ?? {}).length,
  };

  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as {
      fetchedAt?: number;
      byModel?: Record<string, unknown>;
    };
    return {
      path,
      ...(typeof parsed.fetchedAt === "number" ? { fetchedAt: parsed.fetchedAt } : {}),
      models: Object.keys(parsed.byModel ?? {}).length,
      ...baked,
    };
  } catch {
    return { path, models: 0, ...baked };
  }
}

export interface CapabilitiesForRun {
  capabilities: ModelCapabilities;
  /** Present unless the catalog is switched off, for commands that refresh it. */
  catalog?: ModelsDevCapabilities;
}

/** Long enough for a slow link, short enough not to hold a finished run open. */
const REFRESH_TIMEOUT_MS = 10_000;

/**
 * A refresh that cannot outlive the run it was started from.
 *
 * `Object.assign` because the runtime's `fetch` carries a `preconnect` the type
 * insists on; a plain arrow function is not assignable, and dropping the extra
 * property would be a silent behaviour change for anything that uses it.
 */
const timeBoxedFetch: typeof globalThis.fetch = Object.assign(
  async (input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit) =>
    globalThis.fetch(input, { ...init, signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS) }),
  { preconnect: globalThis.fetch.preconnect },
);

/**
 * Loading reads the cache and stops there — a cold start must never wait on
 * the network. Refreshing is a separate, explicit step.
 */
export async function loadCapabilities(
  config: Config,
  cacheDir: string,
): Promise<CapabilitiesForRun> {
  if (config.capabilities.source === "off") return { capabilities: permissiveCapabilities };

  // The snapshot is handed in rather than reached for: the core does not know
  // where a catalog comes from, and a host that would rather not carry 289 KB
  // simply does not pass one (§M6).
  const snapshot = capabilitySnapshot();

  const catalog = createModelsDevCapabilities({
    cache: fileCapabilityCache(capabilityCachePath(cacheDir)),
    // Names with types: Codex's table is `openai` in models.dev (§5.9.1).
    providers: config.providers,
    ttlMs: config.capabilities.ttlHours * 60 * 60 * 1_000,
    fetchImpl: timeBoxedFetch,
    ...(snapshot === undefined ? {} : { snapshot }),
  });

  await catalog.load();
  return { capabilities: catalog, catalog };
}

/**
 * Freshness is a background job, never a precondition.
 *
 * Started after the run is already under way and its failure is swallowed on
 * purpose: an unreachable models.dev is a reason to keep using yesterday's
 * numbers, not a reason for the agent to stop.
 */
export function refreshInBackground(catalog: ModelsDevCapabilities | undefined): void {
  if (catalog === undefined || !catalog.isStale()) return;
  void catalog.refresh().catch(() => undefined);
}
