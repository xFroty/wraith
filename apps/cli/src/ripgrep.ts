import type { BundledRipgrep } from "@wraith-ai/core";
import RIPGREP_ASSET from "./vendor/rg" with { type: "file" };

/**
 * The copy of ripgrep compiled into this binary — if there is one (§7.1.1).
 *
 * The asset import is static by construction: the bundler has to see a real
 * path at compile time, and a dynamic one is not bundled at all. So the file at
 * `src/vendor/rg` is committed as a placeholder and `scripts/build.ts`
 * overwrites it per target, which is why the build's order is the reverse of
 * the instinctive one — fetch, place, *then* compile.
 *
 * That leaves one question at runtime that a bundler cannot answer: is the
 * thing we were given a real ripgrep, or the placeholder a source checkout
 * still has? Hence the marker. Getting this wrong is silent in the direction
 * that matters — we would hand `spawn` a text file — so it is checked rather
 * than inferred from a build flag.
 */

/** The first line of the committed placeholder. Never in a real executable. */
export const RIPGREP_PLACEHOLDER = "wraith:no-bundled-ripgrep";

/** Injected by `--define` alongside the version, so the name says what it is. */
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
