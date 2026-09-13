import { useEffect, useRef, useSyncExternalStore } from "react";
import { useApp, useInput, usePaste, useWindowSize } from "ink";
import { approvalRows, type ApprovalRow } from "./approval";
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
import { Fullscreen, FRAME_MARGIN } from "./frames/Fullscreen";
import { hitTest } from "./hit";
import { parseMouse } from "./mouse";
import { moveSelection, selectedRow } from "./select";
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

/**
 * `Shift+Tab` as some terminals send it: SS3 `Z` rather than CSI `Z`.
 *
 * Ink's table knows `ESC [ Z` and nothing else, so on a terminal using the SS3
 * form the key produces no `key.tab` at all. That is a cluster of reports
 * against gemini-cli on Windows (#20929, #18185), and the cheapest moment to
 * cover it is the one where this key stops being cosmetic and starts changing
 * who approves a tool call.
 */
const SS3_BACKTAB = `${String.fromCharCode(27)}OZ`;

/** A single digit picks a card row outright, as it does in every other agent. */
const DIGIT = /^[1-9]$/;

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
  const window = useWindowSize();
  const interruptedAt = useRef(0);

  // Three reasons to unmount and only one of them is leaving: a frame switch
  // and an escape from the alternate screen both take the tree down so
  // `startTui` can put it back up afterwards.
  useEffect(() => {
    if (
      state.exitCode !== undefined ||
      state.frameRequest !== undefined ||
      state.suspend !== undefined
    ) {
      exit();
    }
  }, [state.exitCode, state.frameRequest, state.suspend, exit]);

  // Through the controller, not the store: an edit also decides whether the
  // slash menu or `@path` should be open, and that needs the disk.
  const edit = (next: { draft: string; cursor: number }): void => {
    controller.edit(next);
  };

  // Bracketed paste arrives whole, so a pasted block of code lands as one edit
  // instead of as a hundred keystrokes and a hundred renders.
  usePaste((text) => {
    const current = store.get();
    if (current.approval !== undefined) return;
    edit(insert({ draft: current.draft, cursor: current.cursor }, text));
  });

  /**
   * What each row of the card means, in one place.
   *
   * Both `Enter` and the digits land here, so a row cannot come to mean one
   * thing when chosen with the cursor and another when chosen by number — which
   * is the mistake a second switch statement makes eventually.
   */
  const answer = (row: ApprovalRow | undefined): void => {
    if (row === undefined) return;

    switch (row.value) {
      case "once":
        controller.answerApproval({ decision: "approved" });
        return;
      case "turn":
        controller.approveRest();
        return;
      case "always":
        controller.approveAlways();
        return;
      case "auto":
        controller.approveAndAuto();
        return;
      case "refuse":
        controller.answerApproval({
          decision: "denied",
          reason: "the user declined at the card",
        });
    }
  };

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
        return;
      }

      // Only in the fullscreen frame: the classic one is drawn wherever the
      // scrollback happens to be, so a row number says nothing about it. A card
      // is answered from the keyboard — its rows are not laid out from the
      // bottom the way the panel and the composer are.
      // The reader has neither composer nor panel at the rows this arithmetic
      // assumes, so a click there would land on something that is not drawn.
      if (
        mouse.kind === "click" &&
        mode === "fullscreen" &&
        current.approval === undefined &&
        current.viewer === undefined
      ) {
        const overlay = current.overlay;
        const hit = hitTest(
          {
            frameRows: Math.max(1, window.rows - FRAME_MARGIN),
            columns: window.columns,
            draft: current.draft,
            cursor: current.cursor,
            hint: current.hint !== undefined,
            ...(overlay === undefined
              ? {}
              : {
                  panel: {
                    title: overlay.title !== undefined,
                    rows: overlay.rows.length,
                    index: overlay.index,
                    modal: overlay.modal,
                  },
                }),
          },
          mouse,
        );

        if (hit === undefined) return;
        if (hit.target === "panel") controller.acceptOverlay(hit.index);
        else store.update({ cursor: hit.cursor });
      }
      return;
    }

    // Two keys outrank an open card, and only these two. `Ctrl+C` is the way
    // out of an application that has stopped making sense — and until this step
    // the card swallowed it, which is to say it stopped working at exactly the
    // moment somebody reaches for it. `Shift+Tab` changes who answers the
    // *next* question without answering the one on screen (§8.3.1).
    //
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

    // Outranks everything, card included: it changes nothing about the
    // conversation and it is what somebody reaches for when the screen has
    // stopped agreeing with itself (§8.3.2).
    if (key.ctrl && input === "l") {
      controller.repaint();
      return;
    }

    // The only way the classifier from M5.5 reaches somebody who does not read
    // command-line flags. It cycles `ask ↔ auto`; `yolo` is reachable only in a
    // session launched with the flag or configured for it, which is also why
    // this key needs no "not during a turn" exception (§8.3.1).
    if ((key.tab && key.shift) || input === SS3_BACKTAB) {
      controller.cycleApprovalMode();
      return;
    }

    /**
     * A card is a modal question, answered from a cursor rather than a letter.
     *
     * The old rule — anything that is not clearly a yes is a no — is now
     * enforced by the shape instead of by a list of accepted letters: a
     * keypress that lands nowhere moves a cursor at worst, and consent is
     * `Enter` on a row somebody chose. `Esc` refuses this call and leaves the
     * turn running, as it does in both references; a second `Esc`, with no card
     * left, then means "cancel the turn" without anything having to remember a
     * mode.
     */
    if (current.approval !== undefined) {
      const rows = approvalRows(current);

      if (key.upArrow || key.downArrow) {
        store.update({
          approvalChoice: moveSelection(rows, current.approvalChoice, key.upArrow ? -1 : 1),
        });
        return;
      }

      if (key.return) {
        answer(selectedRow(rows, current.approvalChoice));
        return;
      }

      if (DIGIT.test(input)) {
        answer(selectedRow(rows, Number(input) - 1));
        return;
      }

      if (key.escape) {
        controller.answerApproval({
          decision: "denied",
          reason: "the user declined at the card",
        });
      }
      return;
    }

    /**
     * A value being typed outside the composer. Modal for the same reason the
     * card is: the answer is one field, and a keystroke that also reached the
     * composer would be typing a provider's API key into the prompt history.
     */
    const entry = current.entry;
    if (entry !== undefined) {
      if (key.return) return void controller.acceptEntry();
      if (key.escape) return void controller.cancelEntry();
      if (key.backspace || key.delete) return void controller.typeEntry(entry.value.slice(0, -1));
      if (input === "" || key.ctrl || key.meta || key.tab) return;
      // Pastes arrive as one chunk, which is how a key usually gets here.
      if (input.charCodeAt(0) < 0x20) return;
      return void controller.typeEntry(entry.value + input);
    }

    /**
     * The transcript reader. It has the whole frame, so nothing argues with it
     * over the arrows, `Home` or `End` — the keys a composer would have owned.
     */
    const viewer = current.viewer;
    if (viewer !== undefined) {
      if (viewer.typing !== undefined) {
        if (key.return) return void controller.runSearch();
        if (key.escape) return void controller.closeSearch();
        if (key.backspace || key.delete) {
          return void controller.typeSearch(viewer.typing.slice(0, -1));
        }
        if (input === "" || key.ctrl || key.meta || key.tab) return;
        if (input.charCodeAt(0) < 0x20) return;
        return void controller.typeSearch(viewer.typing + input);
      }

      const rows = Math.max(1, (current.viewportRows ?? 1) - 1);

      if (key.escape || (key.ctrl && input === "o")) return void controller.closeReader();
      if (key.upArrow) return void scrollBy(1);
      if (key.downArrow) return void scrollBy(-1);
      if (key.pageUp) return void scrollBy(rows);
      if (key.pageDown) return void scrollBy(-rows);
      if (key.home) return void store.update({ scroll: current.maxScroll ?? 0 });
      if (key.end) return void store.update({ scroll: 0 });
      if (input === "/") return void controller.openSearch();
      if (input === "n" || input === "N") {
        return void controller.stepSearch(input === "n" ? 1 : -1);
      }
      if (input === "[") return void controller.dumpTranscript();
      if (input === "e") return void controller.editTranscript();
      return;
    }

    // A list over the composer. Modal for the picker — it was asked for, and
    // typing into a composer nobody can see is typing into the dark — and
    // advisory for the menus, where everything else goes on being typed.
    const overlay = current.overlay;
    if (overlay !== undefined) {
      if (key.escape) return void controller.closeOverlay();
      if (key.upArrow || key.downArrow) return void controller.moveOverlay(key.upArrow ? -1 : 1);
      if (key.tab && !key.shift) return void controller.acceptOverlay();

      if (overlay.modal) {
        if (key.return) return void controller.acceptOverlay();
        if (DIGIT.test(input)) return void controller.acceptOverlay(Number(input) - 1);
        return;
      }

      if (key.return && !current.draft.endsWith("\\")) {
        controller.acceptOrSubmit();
        return;
      }
    }

    if (key.escape) {
      controller.cancel();
      return;
    }

    // The way back to old lines. In the alternate screen there is no `Ctrl+F`
    // and no mouse selection, so this is the only one there is (§8.3.2).
    if (key.ctrl && input === "o") {
      controller.openReader();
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
