import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CAPABILITY_CACHE_VERSION, configSchema } from "@wraith-ai/core";
import { capabilityCachePath, fileCapabilityStorage, loadCapabilities } from "../src/capabilities";

/**
 * L1 — the promise that "it just works offline" lives here, not in the core.
 *
 * The failures this guards against share a shape: nothing throws, the agent
 * keeps running, and the catalog is quietly wrong or quietly gone.
 */

let dir: string | undefined;
afterEach(() => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function cacheDir(): string {
  dir = mkdtempSync(join(tmpdir(), "wraith-caps-"));
  return dir;
}

describe("the cache file", () => {
  test("round-trips what it was given", async () => {
    const path = join(cacheDir(), "models-dev.json");
    const cache = fileCapabilityStorage(path);

    await cache.write('{"cacheVersion":1}');
    expect(await cache.read()).toBe('{"cacheVersion":1}');
  });

  test("a missing file is a miss, not a failure", async () => {
    expect(await fileCapabilityStorage(join(cacheDir(), "absent.json")).read()).toBeNull();
  });

  /**
   * A file that will never parse again would otherwise fail identically on
   * every future start. Deleting it drops one level instead of one machine
   * being permanently broken.
   */
  test("a corrupt file is deleted and reported as a miss", async () => {
    const path = join(cacheDir(), "models-dev.json");
    writeFileSync(path, "{ this is not json", "utf8");

    expect(await fileCapabilityStorage(path).read()).toBeNull();
    expect(existsSync(path)).toBe(false);
  });

  test("writing leaves no temporary file and no lock behind", async () => {
    const directory = cacheDir();
    const path = join(directory, "models-dev.json");

    await fileCapabilityStorage(path).write('{"cacheVersion":1}');

    expect(existsSync(`${path}.lock`)).toBe(false);
    expect(readFileSync(path, "utf8")).toBe('{"cacheVersion":1}');
  });

  test("a held lock makes the write a no-op rather than a corruption", async () => {
    const path = join(cacheDir(), "models-dev.json");
    writeFileSync(path, '{"cacheVersion":1,"generation":"first"}', "utf8");
    // Fresh lock: another process is mid-write.
    writeFileSync(`${path}.lock`, String(Date.now()), "utf8");

    await fileCapabilityStorage(path).write('{"cacheVersion":1,"generation":"second"}');

    expect(readFileSync(path, "utf8")).toContain("first");
  });

  test("a lock left by a dead process does not disable caching forever", async () => {
    const path = join(cacheDir(), "models-dev.json");
    writeFileSync(`${path}.lock`, String(Date.now() - 60_000), "utf8");

    await fileCapabilityStorage(path).write('{"cacheVersion":1,"generation":"second"}');

    expect(readFileSync(path, "utf8")).toContain("second");
    expect(existsSync(`${path}.lock`)).toBe(false);
  });
});

describe("loading for a run", () => {
  const config = (over: Record<string, unknown> = {}) => configSchema.parse(over);

  test("reads the cache and never reaches for the network", async () => {
    const directory = cacheDir();
    mkdirSync(directory, { recursive: true });
    writeFileSync(
      capabilityCachePath(directory),
      JSON.stringify({
        // From the core, not a literal: what is cached is a projection, and a
        // fixture pinned to an old version silently stops being read.
        cacheVersion: CAPABILITY_CACHE_VERSION,
        fetchedAt: 0,
        byProvider: {},
        byModel: { "test-model": { contextLimit: 4_242 } },
      }),
      "utf8",
    );

    const originalFetch = globalThis.fetch;
    let called = false;
    globalThis.fetch = Object.assign(
      () => {
        called = true;
        throw new Error("the start path must not go to the network");
      },
      { preconnect: originalFetch.preconnect },
    ) as unknown as typeof globalThis.fetch;

    try {
      const { capabilities } = await loadCapabilities(config(), directory);
      // Age is deliberately not a condition of reading: fetchedAt is 0, which
      // is as stale as a cache gets, and it is still used.
      expect(capabilities.lookup("anything", "test-model")?.contextLimit).toBe(4_242);
      expect(called).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("switched off, it knows nothing and blocks nothing", async () => {
    const { capabilities, catalog } = await loadCapabilities(
      config({ capabilities: { source: "off" } }),
      cacheDir(),
    );

    expect(catalog).toBeUndefined();
    expect(capabilities.lookup("openrouter", "anything")).toBeNull();
  });

  test("a corrupt cache degrades to knowing nothing instead of failing the command", async () => {
    const directory = cacheDir();
    mkdirSync(directory, { recursive: true });
    writeFileSync(capabilityCachePath(directory), "not json at all", "utf8");

    const { capabilities } = await loadCapabilities(config(), directory);
    expect(capabilities.lookup("openrouter", "anything")).toBeNull();
  });
});
