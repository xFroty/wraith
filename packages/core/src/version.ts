/**
 * The version, from one place, injected at build time (§11).
 *
 * The first attempt at this is usually wrong, so the shape is spelled out:
 * `--define` substitutes a bare **identifier**, not an exported constant, so
 * `export const CORE_VERSION = "0.0.0"` would never be rewritten however the
 * build is invoked. Hence a free identifier plus `typeof`, which is the one
 * operator that does not throw on something nobody declared.
 *
 * Running from source therefore says `0.0.0-dev`, and that is how a checkout
 * is told apart from a release. A binary that still says it means the flag
 * silently did nothing — which is exactly how `compaction.model` managed to be
 * a knob that validated, displayed and changed nothing for two milestones, so
 * there is a regression test asserting the opposite.
 */

declare const WRAITH_VERSION: string | undefined;

/** What a run from the repository reports. Asserted against, not decoration. */
export const DEV_VERSION = "0.0.0-dev";

export const CORE_VERSION: string =
  typeof WRAITH_VERSION === "string" && WRAITH_VERSION !== "" ? WRAITH_VERSION : DEV_VERSION;

/** Whether this process is running from source rather than a compiled binary. */
export function isDevBuild(): boolean {
  return CORE_VERSION === DEV_VERSION;
}
