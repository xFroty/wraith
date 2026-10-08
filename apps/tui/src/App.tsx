import { useEffect, useRef, useSyncExternalStore } from "react";
import { useApp, useInput, usePaste, useStdin, useWindowSize, type Key } from "ink";
import { approvalRows, type ApprovalRow } from "./approval";
import {
  backspace,
  cleanLine,
  deleteForward,
  deleteWordBackward,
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
import { composerOffset, hitTest, type FrameLayout } from "./hit";
import { parseMouse, type MouseEvent } from "./mouse";
import { moveSelection, selectedRow } from "./select";
import {
  cellAt,
  insideViewport,
  rowAt,
  selectionRange,
  spanFor,
  type SelectionUnit,
  type ViewportProbe,
} from "./selection";
import type { Entry, FrameMode, TuiState } from "./state";

/** What the composer's selection covers, in either direction. */
function composerText(state: TuiState): string {
  const selection = state.composerSelection;
  if (selection === undefined) return "";
  const start = Math.min(selection.anchor, selection.focus);
  const end = Math.max(selection.anchor, selection.focus);
  return state.draft.slice(start, end);
}

/**
 * Keys in, one frame out.
 *
 * Every binding lives here rather than in the component it affects, because
 * two of them are about the application and not about a widget: `Esc` stops a
 * turn, and `Ctrl+C` stops one too, else clears the composer once and leaves
 * the second time. Both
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

/**
 * Who a key or a paste goes to, after the keys that outrank everything. Both
 * handlers ask this one function: a paste routed by its own list once put an
 * API key into the composer under the `/provider` field (§M7.6, point 7).
 */
type KeyboardOwner =
  | { kind: "card" }
  | { kind: "entry"; entry: Entry }
  | { kind: "search"; typing: string }
  | { kind: "reader" }
  | { kind: "picker" }
  | { kind: "composer" };

function keyboardOwner(state: TuiState): KeyboardOwner {
  if (state.approval !== undefined) return { kind: "card" };
  if (state.entry !== undefined) return { kind: "entry", entry: state.entry };
  if (state.viewer !== undefined) {
    const typing = state.viewer.typing;
    return typing === undefined ? { kind: "reader" } : { kind: "search", typing };
  }
  if (state.overlay?.modal === true) return { kind: "picker" };
  return { kind: "composer" };
}

/** Presses on one cell closer together than this are a double or triple click. */
const MULTI_CLICK_MS = 400;

/**
 * How often a drag held past the viewport's edge scrolls it by a row. A timer,
 * because the terminal reports the pointer only when it moves, and holding it
 * still above the transcript is exactly how somebody asks for more (§8.3.5).
 */
const AUTOSCROLL_MS = 50;

export interface AppProps {
  readonly controller: Controller;
  readonly mode: FrameMode;
  /** Lines per wheel notch, from `tui.scrollSpeed`. */
  readonly scrollSpeed: number;
  /** Whether releasing a drag copies it, from `tui.copyOnSelect` (§8.3.5). */
  readonly copyOnSelect?: boolean;
}

/**
 * `Ctrl+Backspace` without the kitty protocol: ^H, while Backspace is DEL.
 *
 * Measured rather than assumed, because the assumption was wrong once: Bun on
 * Windows reads the console in VT mode, and the console encodes the two keys
 * the way an xterm does — `7f` and `08`, not the reverse the Win32 key events
 * suggest. The first version guessed from those and swapped them.
 */
const CTRL_BACKSPACE = "\b";

// `Shift+Enter` and `Ctrl+Enter` differ from `Enter` only under the kitty
// protocol; a line feed is `Ctrl+J` anywhere and `Ctrl+Enter` on Windows.
function breaksLine(input: string, key: Key): boolean {
  if (key.return) return key.shift || key.ctrl || key.meta;
  return input === "\n" || (key.ctrl && input === "j");
}

export function App({ controller, mode, scrollSpeed, copyOnSelect = true }: AppProps) {
  const store = controller.store;
  const state = useSyncExternalStore(store.subscribe, store.get);
  const { exit } = useApp();
  const window = useWindowSize();
  const interruptedAt = useRef(0);

  // The bytes of the key being handled. Ink parses `\b` and DEL as the same
  // Backspace and drops the difference, which is the whole of what tells
  // `Ctrl+Backspace` apart. Declared before `useInput`, so this listener is
  // registered first and has seen the key by the time the handler asks.
  //
  // Ink types `useStdin()` as its public half, but hands back the whole context,
  // and the emitter `useInput` itself listens on is in it. Should a release take
  // it away, `Ctrl+W` and `Alt+Backspace` still delete a word.
  const keys = (useStdin() as { internal_eventEmitter?: NodeJS.EventEmitter })
    .internal_eventEmitter;
  const lastKey = useRef("");
  useEffect(() => {
    if (keys === undefined) return;
    const remember = (data: string): void => {
      lastKey.current = data;
    };
    keys.on("input", remember);
    return () => void keys.off("input", remember);
  }, [keys]);
  // What the fullscreen frame drew and where, for the mouse to find text by.
  const probe = useRef<ViewportProbe | undefined>(undefined);
  const lastPress = useRef<{ at: number; row: number; column: number; count: number } | undefined>(
    undefined,
  );
  const autoscroll = useRef<{ timer: ReturnType<typeof setInterval>; direction: number } | undefined>(
    undefined,
  );

  const stopAutoscroll = (): void => {
    if (autoscroll.current === undefined) return;
    clearInterval(autoscroll.current.timer);
    autoscroll.current = undefined;
  };
  // A timer outliving the tree would scroll a frame that is no longer there.
  useEffect(() => stopAutoscroll, []);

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
  // instead of as a hundred keystrokes and a hundred renders. It goes where a
  // typed character would, which at the card, the reader and a picker is nowhere.
  usePaste((text) => {
    const current = store.get();
    const owner = keyboardOwner(current);
    if (owner.kind === "entry") return void controller.typeEntry(owner.entry.value + cleanLine(text));
    if (owner.kind === "search") return void controller.typeSearch(owner.typing + cleanLine(text));
    if (owner.kind !== "composer") return;
    if (current.selection !== undefined || current.composerSelection !== undefined) {
      store.update({ selection: undefined, composerSelection: undefined });
    }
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

  /**
   * The selection's moving end, put under a screen position.
   *
   * Above the viewport means the start of its top row and below means the end
   * of its bottom one, so a drag that leaves the transcript keeps everything up
   * to the edge rather than snapping back to wherever the pointer left it.
   */
  const extendTo = (row: number, column: number): void => {
    const at = probe.current;
    const current = store.get();
    const selection = current.selection;
    if (at === undefined || selection === undefined) return;

    const drawn = rowAt(at, row);
    if (drawn === undefined) return;
    const edge =
      row < at.top ? 0 : row >= at.top + at.height ? Number.MAX_SAFE_INTEGER : column;
    const lines = [...current.transcript, ...current.pending];
    store.update({ selection: { ...selection, focus: cellAt(drawn, lines, edge), moved: true } });
  };

  /** Scrolls while a drag is held past the viewport, and stops when it comes back. */
  const followEdge = (row: number, column: number): void => {
    const at = probe.current;
    if (at === undefined) return;

    // `scroll` counts from the bottom, so up is positive.
    const direction = row < at.top ? 1 : row >= at.top + at.height ? -1 : 0;
    if (direction === 0) return stopAutoscroll();
    if (autoscroll.current?.direction === direction) return;

    stopAutoscroll();
    const timer = setInterval(() => {
      scrollBy(direction);
      extendTo(row, column);
    }, AUTOSCROLL_MS);
    autoscroll.current = { timer, direction };
  };

  /** The bottom of the frame as `hit.ts` computes it — the composer, the panel. */
  const frameLayout = (current: TuiState): FrameLayout => {
    const overlay = current.overlay;
    return {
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
    };
  };

  /**
   * A drag that started on the composer's text: the caret follows the pointer
   * and the text between is selected, and copied on release like the
   * transcript's (§8.3.5). A press that never moved was only a click.
   */
  const dragComposer = (mouse: MouseEvent & { row: number; column: number }): void => {
    const current = store.get();
    const selection = current.composerSelection;
    if (selection === undefined) return;

    const focus = composerOffset(frameLayout(current), mouse);
    if (mouse.kind === "drag") {
      store.update({ composerSelection: { ...selection, focus }, cursor: focus });
      return;
    }

    if (focus === selection.anchor) {
      store.update({ composerSelection: undefined });
      return;
    }
    store.update({ composerSelection: { ...selection, focus, dragging: false }, cursor: focus });
    if (copyOnSelect) controller.copyText(composerText(store.get()));
  };

  /**
   * One gesture of the left button over the transcript (§8.3.5). Returns
   * whether it was one, so everything else a click can do comes after.
   */
  const selectWithMouse = (mouse: MouseEvent): boolean => {
    const current = store.get();

    if (
      (mouse.kind === "drag" || mouse.kind === "release") &&
      current.composerSelection?.dragging === true &&
      current.selection?.dragging !== true
    ) {
      dragComposer(mouse);
      return true;
    }

    if (mouse.kind === "drag") {
      if (current.selection?.dragging !== true) return true;
      extendTo(mouse.row, mouse.column);
      followEdge(mouse.row, mouse.column);
      return true;
    }

    if (mouse.kind === "release") {
      stopAutoscroll();
      const selection = current.selection;
      if (selection?.dragging !== true) return true;

      // A terminal that knows 1000 but not 1002 reports the press and the
      // release and nothing between: a drag still arrives, as two ends.
      const pressed = lastPress.current;
      if (pressed !== undefined && (pressed.row !== mouse.row || pressed.column !== mouse.column)) {
        extendTo(mouse.row, mouse.column);
      }

      const moved = store.get().selection ?? selection;
      const settled = { ...moved, dragging: false };
      if (selectionRange(settled) === undefined) {
        store.update({ selection: undefined });
        return true;
      }
      store.update({ selection: settled });
      if (copyOnSelect) controller.copySelection();
      return true;
    }

    if (mouse.kind !== "press") return false;

    const at = probe.current;
    if (at === undefined || !insideViewport(at, mouse.row)) return false;
    const drawn = rowAt(at, mouse.row);
    if (drawn === undefined) return true;

    const lines = [...current.transcript, ...current.pending];
    const cell = cellAt(drawn, lines, mouse.column);

    // Shift-click extends, on the terminals that let Shift through at all.
    if (mouse.shift && current.selection !== undefined) {
      store.update({ selection: { ...current.selection, focus: cell, moved: true, dragging: true } });
      return true;
    }

    const now = Date.now();
    const previous = lastPress.current;
    const count =
      previous !== undefined &&
      now - previous.at < MULTI_CLICK_MS &&
      previous.row === mouse.row &&
      previous.column === mouse.column
        ? (previous.count % 3) + 1
        : 1;
    lastPress.current = { at: now, row: mouse.row, column: mouse.column, count };

    const unit: SelectionUnit = count === 2 ? "word" : count === 3 ? "line" : "character";
    const span = spanFor(unit, lines, cell);
    store.update({
      selection: { anchor: span, focus: span, unit, moved: false, dragging: true },
      composerSelection: undefined,
    });
    return true;
  };

  useInput((input, key) => {
    const current = store.get();

    // The terminal's answer to Ink's kitty query: Ink hands it on as input too.
    if (/^\[\?\d+u$/.test(input)) return;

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

      // The classic frame has no rows of its own to point at: it is drawn
      // wherever the scrollback happens to be.
      if (mode !== "fullscreen") return;
      if (selectWithMouse(mouse)) return;

      // A press anywhere else lets go of what was selected.
      if (
        mouse.kind === "press" &&
        (current.selection !== undefined || current.composerSelection !== undefined)
      ) {
        store.update({ selection: undefined, composerSelection: undefined });
      }

      // A card is answered from the keyboard — its rows are not laid out from
      // the bottom the way the panel and the composer are. The reader has
      // neither composer nor panel at the rows this arithmetic assumes, so a
      // click there would land on something that is not drawn.
      if (
        mouse.kind === "press" &&
        current.approval === undefined &&
        current.entry === undefined &&
        current.viewer === undefined
      ) {
        const hit = hitTest(frameLayout(current), mouse);

        if (hit === undefined) return;
        if (hit.target === "panel") controller.acceptOverlay(hit.index);
        // The caret goes where the press landed, and a drag from there selects.
        else {
          store.update({
            cursor: hit.cursor,
            composerSelection: { anchor: hit.cursor, focus: hit.cursor, dragging: true },
          });
        }
      }
      return;
    }

    const interrupt = input.startsWith(ETX) || (key.ctrl && input === "c");

    /**
     * A selection outranks everything below for exactly one key: `Ctrl+C`
     * copies it instead of arming the way out, as it does in Claude Code and
     * opencode. The keys that move the view keep it — scrolling is how the rest
     * of it gets seen — and anything else lets go of it and then does its own
     * job, `Esc` cancelling a turn included (§8.3.5).
     */
    // The composer's selection is simpler: the next key edits the draft it
    // points into, so every key ends it — `Ctrl+C` after copying it.
    const composed = current.composerSelection;
    if (composed !== undefined) {
      store.update({ composerSelection: undefined });
      if (interrupt && composed.anchor !== composed.focus) {
        controller.copyText(composerText(current));
        return;
      }
    }

    if (current.selection !== undefined) {
      if (interrupt && controller.copySelection()) {
        store.update({ selection: undefined });
        return;
      }
      const scrolling = key.pageUp || key.pageDown || (key.ctrl && (key.home || key.end));
      if (!scrolling) store.update({ selection: undefined });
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
    if (interrupt) {
      const now = Date.now();
      if (now - interruptedAt.current < INTERRUPT_WINDOW_MS) {
        controller.requestExit(130);
        return;
      }
      // A running turn is stopped first, as in Claude Code — by the press that
      // starts the cancel only, so a turn that will not end cannot trap anyone.
      if (controller.cancel()) return;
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

    const owner = keyboardOwner(current);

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
    if (owner.kind === "card") {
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
    if (owner.kind === "entry") {
      const entry = owner.entry;
      if (key.return) return void controller.acceptEntry();
      if (key.escape) return void controller.cancelEntry();
      if (key.backspace || key.delete) return void controller.typeEntry(entry.value.slice(0, -1));
      if (input === "" || key.ctrl || key.meta || key.tab) return;
      // A bracketed paste goes to `usePaste`; one without brackets arrives here whole.
      if (input.charCodeAt(0) < 0x20) return;
      return void controller.typeEntry(entry.value + cleanLine(input));
    }

    /**
     * The transcript reader. It has the whole frame, so nothing argues with it
     * over the arrows, `Home` or `End` — the keys a composer would have owned.
     */
    if (owner.kind === "search") {
      if (key.return) return void controller.runSearch();
      if (key.escape) return void controller.closeSearch();
      if (key.backspace || key.delete) return void controller.typeSearch(owner.typing.slice(0, -1));
      if (input === "" || key.ctrl || key.meta || key.tab) return;
      if (input.charCodeAt(0) < 0x20) return;
      return void controller.typeSearch(owner.typing + cleanLine(input));
    }

    if (owner.kind === "reader") {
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
      if (key.ctrl && input === "s" && overlay.kind === "models") {
        return void controller.pickForSession();
      }
      if (key.ctrl && input === "s" && overlay.kind === "efforts") {
        return void controller.pickEffortForSession();
      }

      if (owner.kind === "picker") {
        if (key.return) return void controller.acceptOverlay();
        if (DIGIT.test(input)) return void controller.acceptOverlay(Number(input) - 1);
        return;
      }

      if (key.return && !breaksLine(input, key) && !current.draft.endsWith("\\")) {
        controller.acceptOrSubmit();
        return;
      }
    }

    if (key.escape) {
      controller.cancel();
      return;
    }

    // The way back to old lines. In the alternate screen there is no `Ctrl+F`,
    // so this is the only search there is (§8.3.2).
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

    if (breaksLine(input, key)) {
      edit(insert({ draft: current.draft, cursor: current.cursor }, "\n"));
      return;
    }

    if (key.return) {
      // A trailing backslash continues on the next line: the one way that
      // works in a terminal sending `Shift+Enter` as plain `Enter`.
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
    // With the kitty protocol the chord says `ctrl` outright; without it, only
    // the byte tells it from Backspace. `Ctrl+W` and `Alt+Backspace` are the
    // same everywhere.
    const wordBack =
      (key.backspace && (key.ctrl || key.meta || lastKey.current === CTRL_BACKSPACE)) ||
      (key.ctrl && input === "w");
    if (wordBack) return void edit(deleteWordBackward(caret));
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
    <Fullscreen state={state} store={store} probe={probe} />
  ) : (
    <Classic state={state} />
  );
}
