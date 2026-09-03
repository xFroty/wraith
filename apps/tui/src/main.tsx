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
     * Write the lines that changed, not the screen.
     *
     * Ink defaults this off, and off means `log-update` erases every row it
     * drew last time and writes the frame again — measured at 10.7 KB for one
     * backspace on a 200×60 terminal, to change one character. With it on the
     * same keystroke costs 218 bytes. It buys nothing while scrolling, where
     * every row genuinely does change, and it is not a substitute for drawing
     * fewer frames: the cost of *building* a frame is unaffected (§8.3.2).
     */
    incrementalRendering: true,
    /**
     * Above the rate input arrives at, which is the whole point of the number.
     *
     * This cap never *creates* a frame — a frame happens when something
     * changes, and nothing changes between keypresses. All it decides is
     * whether two events that arrive close together get one frame or two. So
     * it has to sit above the fastest thing a person can send, or the front end
     * draws their input at half rate and looks like it is dropping some.
     *
     * Both input devices were measured rather than guessed, and the wheel is
     * the demanding one:
     *
     *   - a held key repeats at ~30/s on Windows (33 ms). Ink's default of 30
     *     puts the window at 34 ms, right on top of it: 21 of 40 held
     *     backspaces never got their own frame and the echo came 39,6 ms late.
     *   - the wheel sends a notch every ~11,8 ms — 85/s, one report per read.
     *     At 60 that is 41 frames for 80 notches: every other step drawn twice
     *     as long, which reads as a lost notch rather than as a merged one.
     *
     * At 120 both are drawn one for one (80/80 notches, echo 7 ms on a 200×60
     * terminal) for about a fifth more CPU while the wheel is actually
     * turning. A flick faster than this still merges, and should: falling back
     * to coarser steps is the right way to run out of headroom.
     */
    maxFps: 120,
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
