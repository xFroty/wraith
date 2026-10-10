import { render } from "ink";
import { themeFor } from "@wraith-ai/ui-kit";
import { App } from "./App";
import { createController } from "./controller";

/**
 * The Ink front end.
 *
 * Importing this module must never start rendering: `wraith run` loads the CLI
 * only, and React on that path would slow every non-interactive invocation.
 *
 * Assembles nothing. The agent, the store and the session arrive through
 * `TuiDeps`, built by the caller; this side draws them and asks for another
 * agent when the model or the permission mode changes.
 */

export type {
  BuildRequest,
  ClipboardHandle,
  CopyReceipt,
  EditorHandle,
  TitleRequest,
  TuiBuild,
  TuiDeps,
} from "./deps";
export type { ApprovalMode, TuiState } from "./state";

import type { TuiDeps } from "./deps";
import { startMouseTracking } from "./mouse";
import type { FrameMode, Suspend, TuiStore } from "./state";
import { transcriptLines, transcriptText } from "./transcript";

export async function startTui(deps: TuiDeps): Promise<number> {
  const controller = await createController(deps, {
    theme: themeFor({ colour: deps.colour, depth: deps.colourDepth }),
  });
  const store = controller.store;

  // One mount per frame: `/tui` remounts, since Ink fixes the alternate-screen
  // option per instance. Conversation, queue and draft live outside the tree.
  for (;;) {
    const mode = store.get().frame;
    store.update({ frameReady: mode === "classic" ? true : undefined, viewportRows: undefined });
    const watching = watchReady(store, mode, deps.onFrameReady);

    const releaseInput = holdRawMode(deps);
    try {
      await draw(deps, controller, mode);
    } finally {
      releaseInput();
    }
    watching();

    // Writing to the scrollback and running `$EDITOR` both need the screen and
    // keyboard back from Ink, the same gap the frame switch uses.
    const escape = store.get().suspend;
    if (escape !== undefined) {
      await leaveScreen(deps, store, escape);
      store.update({ suspend: undefined });
      continue;
    }

    const requested = store.get().frameRequest;
    if (requested === undefined) break;
    store.update({ frame: requested, frameRequest: undefined, scroll: 0 });
  }

  await controller.close();

  return store.get().exitCode ?? 0;
}

// Ink asks the terminal about the kitty protocol before it takes raw mode, and
// a console still echoing prints the answer: `^[[?0u` ahead of the header.
function holdRawMode(deps: TuiDeps): () => void {
  const stdin = deps.stdin ?? process.stdin;
  if (!stdin.isTTY || stdin.isRaw) return () => {};

  stdin.setRawMode(true);
  // Ink turns it off on its way out; this is for a start that threw.
  return () => {
    if (stdin.isRaw) stdin.setRawMode(false);
  };
}

/**
 * Reports the first drawn frame, once, and stops listening.
 *
 * The classic frame is ready by definition. The fullscreen frame has to set
 * `frameReady` itself, so this waits for that, not for `render()` to return.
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

/**
 * Work that wants the screen back, done with the tree down.
 *
 * Only an editor that needs a terminal comes through here; one that opens a
 * window of its own is launched without any of this (`controller.ts`).
 */
async function leaveScreen(deps: TuiDeps, store: TuiStore, what: Suspend): Promise<void> {
  const state = store.get();

  // Nothing to do in the gap: leaving the screen and coming back to a fresh one
  // is the work.
  if (what === "repaint") return;

  if (what === "scrollback") {
    const out = deps.stdout ?? process.stdout;
    out.write(`${transcriptLines(state, out.columns).join("\n")}\n`);
    return;
  }

  try {
    await deps.editor?.open(transcriptText(state));
  } catch (error) {
    store.append(
      [`could not open an editor: ${error instanceof Error ? error.message : String(error)}`],
      "error",
    );
  }
}

async function draw(
  deps: TuiDeps,
  controller: Awaited<ReturnType<typeof createController>>,
  mode: FrameMode,
): Promise<void> {
  // Only the fullscreen frame takes the wheel: in the classic one the terminal
  // owns the scrollback, and grabbing the mouse would take its scrolling away.
  const stdout = deps.stdout ?? process.stdout;
  const tracking =
    mode === "fullscreen" && deps.mouse ? startMouseTracking(stdout) : undefined;

  const app = (
    <App
      controller={controller}
      mode={mode}
      scrollSpeed={deps.scrollSpeed}
      copyOnSelect={deps.copyOnSelect}
    />
  );
  const instance = render(app, {
    ...(deps.stdin === undefined ? {} : { stdin: deps.stdin }),
    // An injected stdout means a test drives this, and the test must see every
    // frame: `interactive` stops Ink writing only the final frame in CI, and
    // `patchConsole` stays off so the runner's console survives.
    ...(deps.stdout === undefined
      ? {}
      : { stdout: deps.stdout, interactive: true, patchConsole: false }),
    /**
     * Enables the kitty keyboard protocol where the terminal answers Ink's
     * query, which tells `Ctrl+Backspace` from Backspace. Only with a real
     * stdin: the query waits 200 ms for an answer a test stream never gives.
     * Windows Terminal before 1.25 lacks it; `App.tsx` then reads the byte.
     */
    ...(deps.stdin === undefined ? { kittyKeyboard: { mode: "auto" as const } } : {}),
    // Ink's own handler would take the first `Ctrl+C` and leave, and the first
    // one is supposed to clear the composer.
    exitOnCtrlC: false,
    /**
     * Writes the whole screen on every frame, not only the rows that changed.
     * Incremental writes leave fragments of the previous frame on ConPTY until
     * something forces a repaint. Synchronized output does not prevent that:
     * every frame is already bracketed in DEC 2026. This does not make a frame
     * cheaper to build; `maxFps` caps how many are built.
     */
    incrementalRendering: false,
    /**
     * Must sit above the fastest input, the wheel at about 85 notches a second:
     * below that, input is drawn at half rate. The cap never creates a frame;
     * it decides whether two close events get one frame or two. Faster input
     * merges, as intended. At 120 the wheel costs about a fifth more CPU while
     * it turns.
     */
    maxFps: 120,
    /**
     * Only the fullscreen frame takes the alternate screen. The classic frame
     * writes to the terminal's scrollback, and the alternate screen is thrown
     * away on exit, taking the conversation with it.
     *
     * Ink may refuse the flag silently, based on `interactive` and
     * `stdout.isTTY`, so this is a request, not a fact. Whether the screen was
     * granted is decided before `render`, not by it.
     */
    alternateScreen: mode === "fullscreen",
  });

  try {
    await instance.waitUntilExit();
  } finally {
    // Stop before the alternate screen goes away, and on a thrown error too;
    // a terminal still tracking prints escapes on each mouse move after exit.
    tracking?.stop();
  }
}
