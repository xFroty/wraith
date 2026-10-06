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

  // One mount per frame. `/tui` does not redraw — it unmounts the tree and
  // mounts it again with the other alternate-screen setting, because Ink says
  // that option cannot change under a live instance. Nothing is lost across the
  // gap: the conversation, the queue and the half-typed line never lived in the
  // tree in the first place (§8.3).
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

    // The same gap the frame switch uses, for the same reason: neither writing
    // into the terminal's own scrollback nor running `$EDITOR` can happen while
    // Ink owns the screen and the keyboard (§8.3.2).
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

/**
 * Work that wants the screen back, done with the tree down.
 *
 * Only an editor that needs a terminal comes through here; one that opens a
 * window of its own is launched without any of this (`controller.ts`).
 */
async function leaveScreen(deps: TuiDeps, store: TuiStore, what: Suspend): Promise<void> {
  const state = store.get();

  // Nothing to do in the gap: leaving the screen and coming back to a fresh one
  // *is* the work (§8.3.2).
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
  // Only the fullscreen frame takes the wheel. In the classic one the terminal
  // owns the scrollback and grabbing the mouse would replace something that
  // works with something that does not (§8.3.3).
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
    // An injected stdout means a test is driving this, and a test has to see
    // every frame: Ink drops to "write the final frame at unmount" when it
    // believes it is in CI, which is precisely where these run. It also must
    // not take the test runner's console with it.
    ...(deps.stdout === undefined
      ? {}
      : { stdout: deps.stdout, interactive: true, patchConsole: false }),
    /**
     * The kitty keyboard protocol, where the terminal answers Ink's query for
     * it. Legacy encoding cannot tell `Ctrl+Backspace` from Backspace in half
     * the terminals, and the protocol is how gemini-cli and opentui get it:
     * `CSI 127;5u`, with the modifier spelled out. Windows Terminal has it
     * from 1.25; before that the byte decides (`App.tsx`). Only on a real
     * terminal: the query waits 200 ms for an answer a test stream never gives.
     */
    ...(deps.stdin === undefined ? { kittyKeyboard: { mode: "auto" as const } } : {}),
    // Ink's own handler would take the first `Ctrl+C` and leave, and the first
    // one is supposed to clear the composer (§8.3.1).
    exitOnCtrlC: false,
    /**
     * Write the whole screen, not the rows that changed — and this is a
     * reversal of the decision that stood here (§8.3.2).
     *
     * Writing only the changed cells is what ConPTY mishandles: it coalesces
     * the positioned writes and leaves fragments of the previous frame on
     * screen until something forces a repaint, which is why resizing the window
     * "fixed" it. Claude Code ships the same switch as
     * `CLAUDE_CODE_ALT_SCREEN_FULL_REPAINT`, and their wording for the symptom
     * is ours word for word. Synchronized output does not help: we already
     * bracket every frame in DEC 2026 and the fragments survive it.
     *
     * The cost that justified the other choice did not survive re-measurement.
     * It was recorded as 10.7 KB per keystroke at 200×60; measured again at
     * 120 fps it is **743 B at 214×53** (752 B with colour) against 190 B
     * incremental — four times the bytes, and **no difference in latency**
     * (385 ms against 380 ms for ten keys). Twenty-two kilobytes a second while
     * a key is held, on a terminal we measured taking 628 full repaints a
     * second.
     *
     * It is still not a substitute for drawing fewer frames: the cost of
     * *building* a frame is unaffected, and that is what `maxFps` is about.
     */
    incrementalRendering: false,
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
