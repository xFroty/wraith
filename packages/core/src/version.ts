/**
 * The version, from one place, injected at build time.
 *
 * `--define` substitutes a bare identifier, not an exported constant, so this
 * file declares a free identifier and reads it with `typeof`, which does not
 * throw when the identifier is undeclared.
 *
 * Running from source says `0.0.0-dev`, which tells a checkout from a release.
 * A binary that still says `0.0.0-dev` means the flag silently did nothing.
 */

declare const WRAITH_VERSION: string | undefined;

/** What a run from the repository reports. Tests assert against it. */
export const DEV_VERSION = "0.0.0-dev";

export const CORE_VERSION: string =
  typeof WRAITH_VERSION === "string" && WRAITH_VERSION !== "" ? WRAITH_VERSION : DEV_VERSION;

/** Whether this process is running from source rather than a compiled binary. */
export function isDevBuild(): boolean {
  return CORE_VERSION === DEV_VERSION;
}
