import type { AppPaths, BuiltinToolOptions, Config, RipgrepOptions } from "@wraith-ai/core";
import { bundledRipgrep } from "./ripgrep";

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
