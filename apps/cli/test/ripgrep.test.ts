import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bundledRipgrep, RIPGREP_PLACEHOLDER } from "../src/ripgrep";

/**
 * L1 — the seam between a checkout and a release.
 *
 * Small, and it guards something a build cannot: `scripts/build.ts` overwrites
 * `src/vendor/rg` with a real executable and puts the placeholder back
 * afterwards, so an interrupted build leaves a 4 MB binary sitting in the source
 * tree. That state is invisible — everything keeps working — right up until it
 * is committed. This is the test that goes red instead.
 */

const vendorFile = join(import.meta.dir, "..", "src", "vendor", "rg");

describe("the vendored ripgrep slot", () => {
  test("a checkout holds the placeholder, not somebody's executable", async () => {
    expect(readFileSync(vendorFile, "utf8").startsWith(RIPGREP_PLACEHOLDER)).toBe(true);
    expect(await bundledRipgrep()).toBeUndefined();
  });
});
