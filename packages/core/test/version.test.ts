import { describe, expect, test } from "bun:test";
import { CORE_VERSION, DEV_VERSION, isDevBuild } from "../src/version";

/**
 * L1 — half of a pair, and the half that can run without a build.
 *
 * From source the version has to be the dev marker: `--define` fires only
 * during a build, and this is how a checkout is told apart from a release. The
 * other half — a compiled binary that must *not* say this — lives in
 * `apps/cli/test/binary.e2e.test.ts`, because it is the only place the flag is
 * actually applied. Neither assertion means anything on its own: together they
 * are the only thing standing between a working `--define` and a knob that
 * silently does nothing.
 */
describe("the version", () => {
  test("running from source reports the dev marker", () => {
    expect(CORE_VERSION).toBe(DEV_VERSION);
    expect(isDevBuild()).toBe(true);
  });
});
