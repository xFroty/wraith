import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  type CapabilityCache,
  type Config,
  type ModelCapabilities,
  type ModelsDevCapabilities,
  createModelsDevCapabilities,
  permissiveCapabilities,
} from "@wraith-ai/core";

/**
 * The disk half of the capability catalog.
 *
 * The core knows how to fetch and project models.dev but owns no filesystem
 * (§5.10), so the adapter lives here — where a data directory is a sensible
 * thing to have.
 */

export function fileCapabilityCache(path: string): CapabilityCache {
  return {
    async read() {
      try {
        return await readFile(path, "utf8");
      } catch {
        return null;
      }
    },
    async write(text) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text, "utf8");
    },
  };
}

export function capabilityCachePath(cacheDir: string): string {
  return join(cacheDir, "models-dev.json");
}

export interface CapabilitiesForRun {
  capabilities: ModelCapabilities;
  /** Present unless the catalog is switched off, for commands that refresh it. */
  catalog?: ModelsDevCapabilities;
}

/**
 * Loading reads the cache and stops there — a cold start must never wait on
 * the network. Refreshing is a separate, explicit step.
 */
export async function loadCapabilities(
  config: Config,
  cacheDir: string,
): Promise<CapabilitiesForRun> {
  if (config.capabilities.source === "off") return { capabilities: permissiveCapabilities };

  const catalog = createModelsDevCapabilities({
    cache: fileCapabilityCache(capabilityCachePath(cacheDir)),
    providers: Object.keys(config.providers),
    ttlMs: config.capabilities.ttlHours * 60 * 60 * 1_000,
  });

  await catalog.load();
  return { capabilities: catalog, catalog };
}
