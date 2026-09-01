import { render } from "ink";
import { themeFor } from "@wraith-ai/ui-kit";
import { App } from "./App";
import { createController } from "./controller";

/**
 * The Ink front end (milestone M7).
 *
 * This module must never start rendering as a side effect of being imported:
 * `wraith run` loads the CLI only, and pulling React into that path would slow
 * down every non-interactive invocation (§4).
 *
 * What it does not do is assemble anything. The agent, the store and the
 * session arrive through `TuiDeps`, built by whoever has the disk and the
 * network; this side draws them and asks for another agent when the model or
 * the permission mode changes (§8.3).
 */

export type {
  BuildRequest,
  TitleRequest,
  TuiBuild,
  TuiDeps,
} from "./deps";
export type { ApprovalMode, TuiState } from "./state";

import type { TuiDeps } from "./deps";

/**
 * Prose is wrapped to this at most.
 *
 * Wide terminals make wide paragraphs, and a paragraph the eye has to track
 * across two hundred columns is harder to read than the same words in eighty.
 * The floor exists because wrapping below it produces one word per line.
 */
const MAX_WIDTH = 100;
const MIN_WIDTH = 40;

function proseWidth(deps: TuiDeps): number {
  const columns = (deps.stdout ?? process.stdout).columns;
  if (typeof columns !== "number" || columns === 0) return 80;
  return Math.max(MIN_WIDTH, Math.min(columns - 1, MAX_WIDTH));
}

export async function startTui(deps: TuiDeps): Promise<number> {
  const controller = await createController(deps, {
    theme: themeFor({ colour: deps.colour }),
    width: proseWidth(deps),
  });

  const instance = render(<App controller={controller} />, {
    ...(deps.stdin === undefined ? {} : { stdin: deps.stdin }),
    // An injected stdout means a test is driving this, and a test has to see
    // every frame: Ink drops to "write the final frame at unmount" when it
    // believes it is in CI, which is precisely where these run. It also must
    // not take the test runner's console with it.
    ...(deps.stdout === undefined
      ? {}
      : { stdout: deps.stdout, interactive: true, patchConsole: false }),
    // Ink's own handler would take the first `Ctrl+C` and leave, and the first
    // one is supposed to clear the composer (§8.3.1).
    exitOnCtrlC: false,
    /**
     * Not yet, whatever `deps.mode` says.
     *
     * The alternate screen belongs to the fullscreen frame, which arrives in
     * session 2 with its own viewport. The classic frame writes into the
     * terminal's own scrollback, and a screen that is thrown away on exit
     * would take the whole conversation with it — the opposite of what this
     * frame is for (§8.3.2).
     */
    alternateScreen: false,
  });

  await instance.waitUntilExit();
  await controller.close();

  return controller.store.get().exitCode ?? 0;
}
