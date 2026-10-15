import {
  APP_NAME,
  SERVICE_KEY_ENV,
  builtinToolSource,
  webToolSource,
  type AppPaths,
  type BuiltinToolOptions,
  type Config,
  type LoadedConfig,
  type RipgrepOptions,
  type ToolSource,
  type WebToolOptions,
} from "@wraith-ai/core";
import { bundledRipgrep } from "./ripgrep";
import { providerEnv } from "./trust";

/**
 * Tells the core where this application's external programs are: the
 * configured paths, the ripgrep compiled into this binary, and the cache
 * directory an unpacked copy and the Windows job helper live in. The core owns
 * the resolution order.
 */
export async function builtinToolOptions(
  config: Config,
  paths: AppPaths,
): Promise<BuiltinToolOptions> {
  const bundled = await bundledRipgrep();

  const ripgrep: RipgrepOptions = {
    ...(config.tools.ripgrepPath === undefined ? {} : { configured: config.tools.ripgrepPath }),
    ...(bundled === undefined ? {} : { bundled }),
    cacheDir: paths.cacheDir,
  };

  return {
    ...(config.tools.bashPath === undefined ? {} : { bashPath: config.tools.bashPath }),
    cacheDir: paths.cacheDir,
    ripgrep,
  };
}

export interface SearchKey {
  key?: string;
  source: "env" | "stored" | "none";
}

/** The search key, in the order every key here is found: the variable, then the stored one. */
export function searchKey(loaded: LoadedConfig): SearchKey {
  const fromEnv = providerEnv(loaded)(SERVICE_KEY_ENV.exa);
  if (fromEnv !== undefined && fromEnv !== "") return { key: fromEnv, source: "env" };
  const stored = loaded.serviceKeys.exa;
  return stored === undefined ? { source: "none" } : { key: stored, source: "stored" };
}

/** What the web tools get from this application: the switch, the key, and our command for it. */
export function webToolOptions(loaded: LoadedConfig): WebToolOptions {
  if (!loaded.config.web.search.enabled) return { search: false };
  const { key } = searchKey(loaded);
  return {
    ...(key === undefined ? {} : { exaApiKey: key }),
    exaKeyHint: `run "${APP_NAME} key set exa"`,
  };
}

/** Whether search is on and on whose quota — one line, shared by `tools` and `doctor`. */
export function describeSearch(loaded: LoadedConfig): string {
  if (!loaded.config.web.search.enabled) return "off (web.search.enabled)";
  const { source } = searchKey(loaded);
  if (source === "env") return `Exa, key from ${SERVICE_KEY_ENV.exa}`;
  if (source === "stored") return "Exa, key from credentials.json";
  return `Exa, no key — a free quota per address; "${APP_NAME} key set exa" lifts it`;
}

/**
 * Every tool source this application gives an agent.
 *
 * `run`, `chat` and `tools` all take the list from here: a second copy would
 * forget a source.
 */
export async function toolSources(
  config: Config,
  paths: AppPaths,
  web: WebToolOptions,
): Promise<ToolSource[]> {
  return [builtinToolSource(await builtinToolOptions(config, paths)), webToolSource(web)];
}
