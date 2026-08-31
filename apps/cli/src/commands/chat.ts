import { CORE_VERSION } from "@wraith-ai/core";

/**
 * `wraith chat` — the interactive front end.
 *
 * The import is dynamic on purpose: React and Ink are the heaviest thing in the
 * binary, and every non-interactive invocation would pay for them at startup if
 * this module named them at the top (§4, §8.2). The bundler still pulls them in
 * statically, which is what the M6 smoke test checks (§13, risk 6).
 */

export interface ChatOptions {
  cwd: string;
  /**
   * Session-scoped override of `tui.mode`. It exists because the frame is the
   * one thing that can fail before there is any way to type `/tui classic`:
   * a terminal that mishandles the alternate screen needs an escape hatch on
   * the command line (§8.3.2).
   */
  classic: boolean;
}

export async function chatCommand(options: ChatOptions): Promise<number> {
  const { startTui } = await import("@wraith-ai/tui");

  return startTui({
    cwd: options.cwd,
    mode: options.classic ? "classic" : "fullscreen",
    version: CORE_VERSION,
  });
}
