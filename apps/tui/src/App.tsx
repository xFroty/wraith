import { useEffect, useRef, useSyncExternalStore } from "react";
import { useApp, useInput, usePaste } from "ink";
import {
  backspace,
  deleteForward,
  insert,
  moveLeft,
  moveLineEnd,
  moveLineStart,
  moveRight,
  recallNext,
  recallPrevious,
} from "./composer";
import type { Controller } from "./controller";
import { Classic } from "./frames/Classic";
import { Fullscreen } from "./frames/Fullscreen";
import { parseMouse } from "./mouse";
import type { FrameMode } from "./state";

/**
 * Keys in, one frame out.
 *
 * Every binding lives here rather than in the component it affects, because
 * two of them are about the application and not about a widget: `Esc` stops a
 * turn, and `Ctrl+C` clears the composer once and leaves the second time. Both
 * have to work while a card is open, while a turn is streaming, and while the
 * composer has focus — which is to say, from one place (§8.3.1).
 *
 * The tree reads the state and never owns it: `useSyncExternalStore` over the
 * store in `state.ts`, so switching frames in session 2 costs an `unmount()`
 * and nothing else (§8.3).
 */

/** Two presses of `Ctrl+C` inside this window mean "leave" (§8.2.4). */
const INTERRUPT_WINDOW_MS = 2_000;

/**
 * Built rather than written as a literal: a control byte in source is
 * invisible, and an invisible character is one a careless edit removes without
 * anybody noticing (the same reason `ui-kit`'s theme builds its escapes).
 */
const ETX = String.fromCharCode(3);

export interface AppProps {
  readonly controller: Controller;
  readonly mode: FrameMode;
  /** Lines per wheel notch, from `tui.scrollSpeed`. */
  readonly scrollSpeed: number;
}

export function App({ controller, mode, scrollSpeed }: AppProps) {
  const store = controller.store;
  const state = useSyncExternalStore(store.subscribe, store.get);
  const { exit } = useApp();
  const interruptedAt = useRef(0);

  // Two reasons to unmount, and only one of them is leaving: a frame switch
  // takes the tree down so `startTui` can put it up again with the other
  // alternate-screen setting.
  useEffect(() => {
    if (state.exitCode !== undefined || state.frameRequest !== undefined) exit();
  }, [state.exitCode, state.frameRequest, exit]);

  const edit = (next: { draft: string; cursor: number }): void => {
    store.update({ draft: next.draft, cursor: next.cursor, historyIndex: undefined });
  };

  // Bracketed paste arrives whole, so a pasted block of code lands as one edit
  // instead of as a hundred keystrokes and a hundred renders.
  usePaste((text) => {
    const current = store.get();
    if (current.approval !== undefined) return;
    edit(insert({ draft: current.draft, cursor: current.cursor }, text));
  });

  /** Clamped here rather than in the frame: only the frame knows the ceiling. */
  const scrollBy = (rows: number): void => {
    const current = store.get();
    const ceiling = current.maxScroll ?? 0;
    store.update({ scroll: Math.min(ceiling, Math.max(0, current.scroll + rows)) });
  };

  useInput((input, key) => {
    const current = store.get();

    // Mouse reports are swallowed whether or not they mean anything here: a
    // click that fell through would type `[<0;12;7M` into the composer, and a
    // wheel event in the classic frame belongs to the terminal, which still
    // owns the scrollback there.
    const mouse = parseMouse(input);
    if (mouse !== undefined) {
      if (mouse.kind === "wheel" && mode === "fullscreen" && current.approval === undefined) {
        scrollBy(mouse.direction === "up" ? scrollSpeed : -scrollSpeed);
      }
      return;
    }

    // A card is a modal question. Anything that is not clearly a yes is a no —
    // a prompt that takes a stray keypress for consent is worse than none.
    if (current.approval !== undefined) {
      if (input === "y" || input === "Y") {
        controller.answerApproval({ decision: "approved" });
      } else if (input === "a" || input === "A") {
        controller.approveRest();
      } else if (input === "n" || input === "N" || key.escape || key.return) {
        controller.answerApproval({
          decision: "denied",
          reason: "the user declined at the card",
        });
      }
      return;
    }

    // `startsWith` rather than equality: a terminal may hand over two presses
    // in one chunk, and a `Ctrl+C` that only counts when it arrives alone is a
    // `Ctrl+C` that does nothing exactly when somebody is hammering it.
    if (input.startsWith(ETX) || (key.ctrl && input === "c")) {
      const now = Date.now();
      if (now - interruptedAt.current < INTERRUPT_WINDOW_MS) {
        controller.requestExit(130);
        return;
      }
      interruptedAt.current = now;
      store.update({
        draft: "",
        cursor: 0,
        historyIndex: undefined,
        hint: "press Ctrl+C again within two seconds to leave",
      });
      return;
    }

    if (key.escape) {
      controller.cancel();
      return;
    }

    // Scrolling the viewport. Only the fullscreen frame has one — in the
    // classic frame the terminal scrolls, and taking `PgUp` away from it would
    // replace something that works with something that does not.
    //
    // `Ctrl+Home`/`Ctrl+End` rather than bare `Home`/`End`, which belong to the
    // composer: a key that means two things depending on where the eye is
    // means neither (§8.3.3, point 6).
    if (mode === "fullscreen") {
      const page = Math.max(1, (current.viewportRows ?? 1) - 1);

      if (key.pageUp) return void scrollBy(page);
      if (key.pageDown) return void scrollBy(-page);
      if (key.ctrl && key.home) return void store.update({ scroll: current.maxScroll ?? 0 });
      if (key.ctrl && key.end) return void store.update({ scroll: 0 });
    }

    // `Shift+Tab` is the only way the classifier from M5.5 reaches somebody who
    // does not read command-line flags (§8.3.1).
    if (key.tab && key.shift) {
      controller.cycleApprovalMode();
      return;
    }

    if (key.return) {
      // A trailing backslash continues on the next line. Terminals disagree
      // about what `Shift+Enter` and `Ctrl+J` even send, and a multi-line
      // prompt must not depend on which one is in front of us.
      if (current.draft.endsWith("\\")) {
        edit(insert({ draft: current.draft.slice(0, -1), cursor: current.cursor - 1 }, "\n"));
        return;
      }
      controller.submit(current.draft);
      return;
    }

    if (key.upArrow) {
      // Only from an untouched composer: `↑` inside a half-written prompt
      // would throw the prompt away, and there is no undo here.
      if (current.draft !== "" && current.historyIndex === undefined) return;
      const recalled = recallPrevious({
        history: current.history,
        index: current.historyIndex,
        draft: current.draft,
      });
      if (recalled !== undefined) store.update(recalled);
      return;
    }

    if (key.downArrow) {
      const recalled = recallNext({
        history: current.history,
        index: current.historyIndex,
        draft: current.draft,
      });
      if (recalled !== undefined) store.update(recalled);
      return;
    }

    const caret = { draft: current.draft, cursor: current.cursor };

    if (key.leftArrow) return void edit(moveLeft(caret));
    if (key.rightArrow) return void edit(moveRight(caret));
    if (key.home) return void edit(moveLineStart(caret));
    if (key.end) return void edit(moveLineEnd(caret));
    if (key.backspace) return void edit(backspace(caret));
    if (key.delete) return void edit(deleteForward(caret));

    // Control sequences we did not name are dropped rather than typed: an
    // unhandled arrow key ending up inside the prompt is how a composer starts
    // looking haunted.
    if (input === "" || key.ctrl || key.meta || key.tab) return;
    if (input.charCodeAt(0) < 0x20) return;

    edit(insert(caret, input));
  });

  return mode === "fullscreen" ? (
    <Fullscreen state={state} store={store} />
  ) : (
    <Classic state={state} />
  );
}
