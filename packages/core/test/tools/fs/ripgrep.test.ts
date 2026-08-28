import { afterAll, describe, expect, test } from "bun:test";
import { statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "@wraith-ai/testing";
import {
  checkRipgrep,
  describeRipgrep,
  resolveRipgrep,
  unpackedRipgrepPath,
  withSpawnRetry,
  type RipgrepDeps,
} from "../../../src/tools/fs/ripgrep";

/**
 * L1 — where ripgrep comes from (§7.1.1).
 *
 * Every dependency is injected because the interesting branches need a machine
 * with a half-broken unpack to reproduce otherwise, and because the failures
 * this file guards against are the silent kind: a bundled copy that never
 * unpacks, an override that is quietly ignored, a status that says "fine" about
 * a binary nobody ran.
 */

interface Recorder extends RipgrepDeps {
  unpacked: string[];
  probed: string[];
}

function deps(overrides: Partial<RipgrepDeps> = {}, platform = "linux"): Recorder {
  const unpacked: string[] = [];
  const probed: string[] = [];

  return {
    platform,
    unpacked,
    probed,
    exists: async () => false,
    unpack: async (_from, to) => {
      unpacked.push(to);
    },
    probe: async (path) => {
      probed.push(path);
      return true;
    },
    ...overrides,
  };
}

const bundled = { path: "/$bunfs/root/rg-abc123", version: "14.1.1" };

describe("resolving ripgrep", () => {
  test("nothing configured and nothing bundled means the one on PATH", async () => {
    expect(await resolveRipgrep({}, deps())).toEqual({ mode: "path", path: "rg" });
  });

  /**
   * The knob exists because the vendor with the largest install base still
   * collects "cannot find it despite correct configuration" reports. It is
   * worth nothing unless it wins over the copy we ship.
   */
  test("tools.ripgrepPath wins over the bundled copy, which is not even unpacked", async () => {
    const recorder = deps();
    const status = await resolveRipgrep(
      { configured: "/opt/rg", bundled, cacheDir: "/cache" },
      recorder,
    );

    expect(status).toEqual({ mode: "configured", path: "/opt/rg" });
    expect(recorder.unpacked).toEqual([]);
  });

  test("a bundled copy is unpacked under a name carrying its version", async () => {
    const recorder = deps();
    const status = await resolveRipgrep({ bundled, cacheDir: "/cache" }, recorder);

    expect(status).toEqual({
      mode: "bundled",
      path: unpackedRipgrepPath("/cache", "14.1.1", "linux"),
      version: "14.1.1",
    });
    expect(recorder.unpacked).toEqual([unpackedRipgrepPath("/cache", "14.1.1", "linux")]);
  });

  test("Windows gets the extension, and the version keeps releases apart", () => {
    expect(unpackedRipgrepPath("C:/cache", "14.1.1", "win32")).toContain("rg-14.1.1.exe");
    expect(unpackedRipgrepPath("/cache", "15.2.0", "linux")).toContain("rg-15.2.0");
    expect(unpackedRipgrepPath("/cache", "15.2.0", "linux")).not.toContain(".exe");
  });

  test("an already unpacked copy is reused rather than written again", async () => {
    const recorder = deps({ exists: async () => true });
    await resolveRipgrep({ bundled, cacheDir: "/cache" }, recorder);

    expect(recorder.unpacked).toEqual([]);
  });

  /**
   * Point 1 of the four. Without it, one failed copy leaves the agent with no
   * search at all — and that failure is invisible: results just come back empty.
   */
  test("a copy that will not unpack falls through to PATH instead of failing", async () => {
    const recorder = deps({
      unpack: async () => {
        throw new Error("EACCES");
      },
    });

    expect(await resolveRipgrep({ bundled, cacheDir: "/cache" }, recorder)).toEqual({
      mode: "path",
      path: "rg",
    });
  });

  test("a bundled copy with nowhere to unpack to is not claimed", async () => {
    expect(await resolveRipgrep({ bundled }, deps())).toEqual({ mode: "path", path: "rg" });
  });
});

describe("checking ripgrep, which is what doctor prints", () => {
  test("a resolved copy that runs is reported as it was resolved", async () => {
    const recorder = deps({ exists: async () => true });
    const status = await checkRipgrep({ bundled, cacheDir: "/cache" }, recorder);

    expect(status.mode).toBe("bundled");
    expect(recorder.probed).toEqual([unpackedRipgrepPath("/cache", "14.1.1", "linux")]);
  });

  test("a bundled copy that unpacks but will not run falls back to PATH", async () => {
    const target = unpackedRipgrepPath("/cache", "14.1.1", "linux");
    const recorder = deps({
      exists: async () => true,
      probe: async (path) => path !== target,
    });

    expect(await checkRipgrep({ bundled, cacheDir: "/cache" }, recorder)).toEqual({
      mode: "path",
      path: "rg",
    });
  });

  /**
   * The whole point of the command: an environment with no ripgrep has to say
   * so, listing where it looked. Reporting "fine" here is the failure mode M6
   * added `doctor` to prevent.
   */
  test("nothing that runs is reported as missing, with everywhere we looked", async () => {
    const recorder = deps({ exists: async () => true, probe: async () => false });
    const status = await checkRipgrep({ bundled, cacheDir: "/cache" }, recorder);

    expect(status).toEqual({
      mode: "missing",
      tried: [unpackedRipgrepPath("/cache", "14.1.1", "linux"), "rg"],
    });
  });

  /**
   * A configured path is the user's explicit answer. Quietly using something
   * else would make `doctor` agree with a configuration that is not in force —
   * which is exactly the disagreement the command exists to expose.
   */
  test("a configured path that will not run is reported, not silently replaced", async () => {
    const recorder = deps({ probe: async (path) => path === "rg" });
    const status = await checkRipgrep({ configured: "/opt/rg" }, recorder);

    expect(status).toEqual({ mode: "missing", tried: ["/opt/rg"] });
  });
});

/**
 * The injected ports above prove the order; this proves the default one works.
 *
 * Worth its own block because the real `unpack` is where this shipped broken:
 * the first version used `copyFile`, which cannot read a compiled binary's
 * virtual filesystem, so the unpack failed on every start and the PATH fallback
 * quietly covered for it. Nothing in the suite noticed, because every test
 * injected its own copier.
 */
describe("unpacking for real, on a real disk", () => {
  const dir = makeTempDir("wraith-rg-unpack-");
  afterAll(() => dir.cleanup());

  test("writes an executable copy and reuses it next time", async () => {
    const source = join(dir.path, "pretend-rg");
    writeFileSync(source, "#!/bin/sh\necho pretend\n", "utf8");
    const cacheDir = join(dir.path, "cache");

    const first = await resolveRipgrep({
      bundled: { path: source, version: "9.9.9" },
      cacheDir,
    });

    expect(first.mode).toBe("bundled");
    const target = unpackedRipgrepPath(cacheDir, "9.9.9", process.platform);
    expect(statSync(target).size).toBeGreaterThan(0);

    // Second time round it must not rewrite a file another process may be
    // executing — which is also why the version is in the name.
    const before = statSync(target).mtimeMs;
    const second = await resolveRipgrep({
      bundled: { path: source, version: "9.9.9" },
      cacheDir,
    });

    expect(second).toEqual(first);
    expect(statSync(target).mtimeMs).toBe(before);
  });

  test("a source that is not there falls through to PATH", async () => {
    const status = await resolveRipgrep({
      bundled: { path: join(dir.path, "absent"), version: "9.9.9" },
      cacheDir: join(dir.path, "cache2"),
    });

    expect(status).toEqual({ mode: "path", path: "rg" });
  });
});

describe("retrying a spawn that was only momentarily impossible", () => {
  function failing(codes: (string | undefined)[]): () => Promise<string> {
    let attempt = 0;
    return async () => {
      const code = codes[attempt];
      attempt += 1;
      if (code === undefined) return `ok after ${String(attempt)}`;
      throw Object.assign(new Error(code), { code });
    };
  }

  test("a held executable is tried again and then works", async () => {
    expect(await withSpawnRetry(failing(["ETXTBSY", undefined]), 0)).toBe("ok after 2");
  });

  /**
   * The retry must not turn a real answer into a slow one. A missing binary is
   * information — it is what produces the install hint naming `tools.ripgrepPath`.
   */
  test("a missing binary is not retried", async () => {
    const run = failing(["ENOENT", undefined]);
    await expect(withSpawnRetry(run, 0)).rejects.toThrow("ENOENT");
  });

  test("a lock that never clears eventually gives up", async () => {
    const run = failing(["EAGAIN", "EAGAIN", "EAGAIN", undefined]);
    await expect(withSpawnRetry(run, 0)).rejects.toThrow("EAGAIN");
  });
});

describe("describing the status", () => {
  test("every mode says which one it is and where", () => {
    expect(describeRipgrep({ mode: "bundled", path: "/c/rg", version: "14.1.1" })).toContain(
      "14.1.1",
    );
    expect(describeRipgrep({ mode: "configured", path: "/opt/rg" })).toContain("ripgrepPath");
    expect(describeRipgrep({ mode: "path", path: "rg" })).toContain("PATH");
    expect(describeRipgrep({ mode: "missing", tried: ["a", "b"] })).toContain("a, b");
  });
});
