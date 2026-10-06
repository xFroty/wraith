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
 * How this application tells the core where its two external programs are.
 *
 * It exists because `run` and `tools` both need the answer and neither should
 * own it: the day a third command needs a tool set, the version that forgets
 * the bundled ripgrep is the one that gets copied. The core owns the resolution
 * order (§7.1.1); all that is decided here is what to hand it — the configured
 * paths, the copy compiled into this binary, and where an unpacked one may live.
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
    ripgrep,
  };
}

export interface SearchKey {
  key?: string;
  source: "env" | "stored" | "none";
}

/** The search key, in the order every key here is found: the variable, then the stored one (§5.14). */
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
 * One list for `run`, `chat` and `tools`, for the reason `builtinToolOptions`
 * is one function: a second copy is the one that forgets a source.
 */
export async function toolSources(
  config: Config,
  paths: AppPaths,
  web: WebToolOptions,
): Promise<ToolSource[]> {
  return [builtinToolSource(await builtinToolOptions(config, paths)), webToolSource(web)];
}
