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
import { startMouseTracking } from "./mouse";
import type { FrameMode, TuiStore } from "./state";

export async function startTui(deps: TuiDeps): Promise<number> {
  const controller = await createController(deps, {
    theme: themeFor({ colour: deps.colour }),
  });
  const store = controller.store;

  // One mount per frame. `/tui` does not redraw — it unmounts the tree and
  // mounts it again with the other alternate-screen setting, because Ink says
  // that option cannot change under a live instance. Nothing is lost across the
  // gap: the conversation, the queue and the half-typed line never lived in the
  // tree in the first place (§8.3).
  for (;;) {
    const mode = store.get().frame;
    store.update({ frameReady: mode === "classic" ? true : undefined, viewportRows: undefined });
    const watching = watchReady(store, mode, deps.onFrameReady);

    await draw(deps, controller, mode);
    watching();

    const requested = store.get().frameRequest;
    if (requested === undefined) break;
    store.update({ frame: requested, frameRequest: undefined, scroll: 0 });
  }

  await controller.close();

  return store.get().exitCode ?? 0;
}

/**
 * Reports the first drawn frame, once, and stops listening.
 *
 * The classic frame is ready by definition — it writes lines, and lines either
 * appear or the terminal is broken in a way no counter helps with. The
 * fullscreen one has to prove it, which is why this waits for the frame to say
 * so rather than for `render()` to return.
 */
function watchReady(
  store: TuiStore,
  mode: FrameMode,
  report: ((mode: FrameMode) => void) | undefined,
): () => void {
  if (report === undefined) return () => {};

  let reported = false;
  const check = (): void => {
    if (reported || store.get().frameReady !== true) return;
    reported = true;
    report(mode);
  };

  const unsubscribe = store.subscribe(check);
  check();
  return unsubscribe;
}

async function draw(
  deps: TuiDeps,
  controller: Awaited<ReturnType<typeof createController>>,
  mode: FrameMode,
): Promise<void> {
  // Only the fullscreen frame takes the wheel. In the classic one the terminal
  // owns the scrollback and grabbing the mouse would replace something that
  // works with something that does not (§8.3.3).
  const stdout = deps.stdout ?? process.stdout;
  const tracking =
    mode === "fullscreen" && deps.mouse ? startMouseTracking(stdout) : undefined;

  const instance = render(<App controller={controller} mode={mode} scrollSpeed={deps.scrollSpeed} />, {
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
     * The alternate screen belongs to the fullscreen frame and to nothing else.
     * The classic frame writes into the terminal's own scrollback, and a screen
     * thrown away on exit would take the whole conversation with it — the
     * opposite of what that frame is for (§8.3.2).
     *
     * Ink resolves this against `interactive` and `stdout.isTTY` and, when it
     * refuses, says nothing and returns nothing. So this flag is a request, not
     * a fact: whether the fullscreen frame actually got a screen is answered
     * before `render`, not by it (§M7, session 2, step 3).
     */
    alternateScreen: mode === "fullscreen",
  });

  try {
    await instance.waitUntilExit();
  } finally {
    // Before the alternate screen goes away, and on the way out of a thrown
    // error too: a terminal left tracking spits escapes at every mouse movement
    // after the program is gone.
    tracking?.stop();
  }
}
