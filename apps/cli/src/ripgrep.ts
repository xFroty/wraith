import type { BundledRipgrep } from "@wraith-ai/core";
import RIPGREP_ASSET from "./vendor/rg" with { type: "file" };

/**
 * The copy of ripgrep compiled into this binary, if there is one.
 *
 * The asset import must be static: a dynamic path is not bundled at all.
 * `src/vendor/rg` is committed as a placeholder. `scripts/build.ts` fetches
 * the real one, places it over that file, then compiles. `RIPGREP_PLACEHOLDER`
 * tells the two apart; a wrong answer is silent and would hand the placeholder
 * to `spawn`.
 */

/** The first line of the committed placeholder. Never in a real executable. */
export const RIPGREP_PLACEHOLDER = "wraith:no-bundled-ripgrep";

/** Injected by `--define` alongside the version. */
declare const WRAITH_RIPGREP_VERSION: string | undefined;

const VERSION: string =
  typeof WRAITH_RIPGREP_VERSION === "string" && WRAITH_RIPGREP_VERSION !== ""
    ? WRAITH_RIPGREP_VERSION
    : "unknown";

/**
 * `Bun.file` rather than `node:fs`, because this path is usually not on a disk:
 * inside a compiled binary it points into the virtual filesystem, which Bun's
 * own file API is the documented way to read. Only the first bytes are touched,
 * so recognising a five-megabyte executable costs nothing.
 */
export async function bundledRipgrep(): Promise<BundledRipgrep | undefined> {
  try {
    const file = Bun.file(RIPGREP_ASSET);
    if (file.size <= RIPGREP_PLACEHOLDER.length) return undefined;

    const head = await file.slice(0, RIPGREP_PLACEHOLDER.length).text();
    if (head === RIPGREP_PLACEHOLDER) return undefined;

    return { path: RIPGREP_ASSET, version: VERSION };
  } catch {
    // An unreadable asset is exactly the case the PATH fallback exists for.
    return undefined;
  }
}
