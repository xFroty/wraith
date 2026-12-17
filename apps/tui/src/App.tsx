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
  pastedPath,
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
import { type Entry, type FrameMode, type TuiState, onScreen } from "./state";

/** What the composer's selection covers, in either direction. */
function composerText(state: TuiState): string {
  const selection = state.composerSelection;
  if (selection === undefined) return "";
  const start = Math.min(selection.anchor, selection.focus);
  const end = Math.max(selection.anchor, selection.focus);
  return state.draft.slice(start, end);
}

/**
 * Every binding lives in `App`, not in the widget it affects. `Esc` and
 * `Ctrl+C` stop a running turn, and must work while a card is open, while a
 * turn streams and while the composer has focus; `Ctrl+C` otherwise clears the
 * composer. The tree reads the store through `useSyncExternalStore` and never
 * owns state, so switching frames costs an `unmount()` and nothing else.
 */

/** Two presses of `Ctrl+C` inside this window mean "leave". */
const INTERRUPT_WINDOW_MS = 2_000;

/**
 * Built rather than written as a literal: a control byte in source is
 * invisible, and a careless edit removes it without anybody noticing.
 */
const ETX = String.fromCharCode(3);

/**
 * `Shift+Tab` as some terminals send it: SS3 `Z` rather than CSI `Z`.
 *
 * Ink's table knows `ESC [ Z` and nothing else, so on a terminal using the SS3
 * form the key produces no `key.tab` at all. This key changes who approves a
 * tool call.
 */
const SS3_BACKTAB = `${String.fromCharCode(27)}OZ`;

/** A single digit picks a card row outright. */
const DIGIT = /^[1-9]$/;

/**
 * Who a key or a paste goes to, after the keys that outrank everything. Both
 * handlers ask this one function, so a paste and a key route the same way.
 */
type KeyboardOwner =
  | { kind: "card" }
  | { kind: "entry"; entry: Entry }
  | { kind: "search"; typing: string }
  | { kind: "reader" }
  | { kind: "agent" }
  | { kind: "picker" }
  | { kind: "composer" };

function keyboardOwner(state: TuiState): KeyboardOwner {
  if (state.approval !== undefined) return { kind: "card" };
  if (state.entry !== undefined) return { kind: "entry", entry: state.entry };
  if (state.viewer !== undefined) {
    const typing = state.viewer.typing;
    return typing === undefined ? { kind: "reader" } : { kind: "search", typing };
  }
  if (state.agentView !== undefined) return { kind: "agent" };
  if (state.overlay?.modal === true) return { kind: "picker" };
  return { kind: "composer" };
}

/** Presses on one cell closer together than this are a double or triple click. */
const MULTI_CLICK_MS = 400;

/**
 * How often a drag held past the viewport's edge scrolls it by a row. A timer,
 * because the terminal reports the pointer only when it moves.
 */
const AUTOSCROLL_MS = 50;

export interface AppProps {
  readonly controller: Controller;
  readonly mode: FrameMode;
  /** Lines per wheel notch, from `tui.scrollSpeed`. */
  readonly scrollSpeed: number;
  /** Whether releasing a drag copies it, from `tui.copyOnSelect`. */
  readonly copyOnSelect?: boolean;
}

/**
 * `Ctrl+Backspace` without the kitty protocol: ^H, while Backspace is DEL.
 *
 * On Windows, Bun reads the console in VT mode, and the console encodes
 * `Ctrl+Backspace` as `08` and Backspace as `7f`, the way an xterm does.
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

  // The bytes of the key being handled. Ink reads `\b` and DEL as the same
  // Backspace, so only these bytes tell `Ctrl+Backspace` apart. Declared
  // before `useInput`, so this listener sees each key first.
  //
  // `useStdin()` is typed without the emitter `useInput` listens on, though
  // the context has it. Without that emitter, `Ctrl+W` and `Alt+Backspace`
  // still delete a word.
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

  // The tree unmounts on `exitCode`, `frameRequest` or `suspend`. Only
  // `exitCode` is leaving; `startTui` mounts the tree again after the others.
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

  // A bracketed paste arrives whole and lands as one edit. It goes where a
  // typed character would: nowhere at the card, the reader or a picker.
  usePaste((text) => {
    const current = store.get();
    const owner = keyboardOwner(current);
    if (owner.kind === "entry") return void controller.typeEntry(owner.entry.value + cleanLine(text));
    if (owner.kind === "search") return void controller.typeSearch(owner.typing + cleanLine(text));
    if (owner.kind !== "composer") return;
    if (current.selection !== undefined || current.composerSelection !== undefined) {
      store.update({ selection: undefined, composerSelection: undefined });
    }
    if (pastedPath(text) === undefined) return void edit(insert({ draft: current.draft, cursor: current.cursor }, text));
    // A dragged image arrives as its path. Read from the store when it lands,
    // since keys may have moved the caret meanwhile.
    void controller.pastePath(text).then((attached) => {
      if (attached) return;
      const now = store.get();
      edit(insert({ draft: now.draft, cursor: now.cursor }, text));
    });
  });

  /**
   * What each row of the card means, in one place. `Enter` and the digits both
   * land here, so a row means the same thing however it is chosen.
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

  /** Clamps to `maxScroll`, the ceiling only the frame knows. */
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
   * to the edge.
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
    const shown = onScreen(current);
    const lines = [...shown.transcript, ...shown.pending];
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
      activity: onScreen(current).activity !== undefined,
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
   * transcript's. A press that never moved was only a click.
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
   * One gesture of the left button over the transcript. Returns whether it was
   * one, so everything else a click can do comes after.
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

    const shown = onScreen(current);
    const lines = [...shown.transcript, ...shown.pending];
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

    // Mouse reports are always swallowed: a click that fell through would be
    // typed into the composer. In the classic frame, wheel events belong to
    // the terminal, which owns the scrollback.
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

      // A card is answered from the keyboard: its rows are not laid out from
      // the bottom, as the panel and the composer are. The reader has
      // neither composer nor panel at the rows `hitTest` assumes, so a
      // click there would land on something that is not drawn.
      if (
        mouse.kind === "press" &&
        current.approval === undefined &&
        current.entry === undefined &&
        current.viewer === undefined &&
        // Nor does an agent being watched: no composer is drawn.
        current.agentView === undefined
      ) {
        const hit = hitTest(frameLayout(current), mouse);

        if (hit === undefined) return;
        if (hit.target === "panel") controller.acceptOverlay(hit.index, "pick");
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
     * copies it instead of arming the way out. Keys that move the view keep
     * it; anything else lets go of it, then does its own job, `Esc`
     * cancelling a turn included.
     */
    // The composer's selection ends with the next key. That key edits the
    // draft it points into, and `Ctrl+C` copies it.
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

    // Two keys outrank an open card, and only these two: `Ctrl+C`, the way out
    // of the application, and `Shift+Tab`, which changes who answers the
    // *next* question without answering the one on screen.
    //
    // `startsWith` rather than equality: a terminal may send two presses in one
    // chunk, and equality would miss them.
    if (interrupt) {
      const now = Date.now();
      if (now - interruptedAt.current < INTERRUPT_WINDOW_MS) {
        controller.requestExit();
        return;
      }
      // A running turn is stopped first, by the press that starts the cancel
      // only, so a turn that will not end cannot trap anyone.
      if (controller.cancel()) return;
      interruptedAt.current = now;
      store.update({
        draft: "",
        cursor: 0,
        attachments: [],
        historyIndex: undefined,
        hint: "press Ctrl+C again within two seconds to leave",
      });
      return;
    }

    // Outranks everything, card included: it changes nothing about the
    // conversation.
    if (key.ctrl && input === "l") {
      controller.repaint();
      return;
    }

    // The way to reach the classifier without a command-line flag. It cycles
    // `ask ↔ auto`; `yolo` is reachable only in a session launched with the
    // flag or configured for it, so this key needs no "not during a turn"
    // exception.
    if ((key.tab && key.shift) || input === SS3_BACKTAB) {
      controller.cycleApprovalMode();
      return;
    }

    const owner = keyboardOwner(current);

    /**
     * A card is a modal question, answered from a cursor rather than a letter.
     * A keypress that lands nowhere moves the cursor at worst, and consent is
     * `Enter` on a row somebody chose. `Esc` refuses this call and leaves the
     * turn running; a second `Esc`, with no card left, cancels the turn.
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
     * A value typed outside the composer, modal like the card: a keystroke
     * that also reached the composer would type a provider's API key into
     * the prompt history.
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
     * The transcript reader. It has the whole frame, so the arrows, `Home` and
     * `End` are its own rather than the composer's.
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

    // An agent being watched: no composer, so the arrows scroll, and only
    // `Esc` and the reader lead anywhere.
    if (owner.kind === "agent") {
      const rows = Math.max(1, (current.viewportRows ?? 1) - 1);

      if (key.escape) return void controller.closeAgent();
      if (key.ctrl && input === "o") return void controller.openReader();
      if (key.upArrow) return void scrollBy(1);
      if (key.downArrow) return void scrollBy(-1);
      if (key.pageUp) return void scrollBy(rows);
      if (key.pageDown) return void scrollBy(-rows);
      if (key.home) return void store.update({ scroll: current.maxScroll ?? 0 });
      if (key.end) return void store.update({ scroll: 0 });
      return;
    }

    // A list over the composer; what its keys do is the list's own. The picker
    // is modal: other keys are ignored. The menus are advisory, so everything
    // else goes on being typed.
    const overlay = current.overlay;
    if (overlay !== undefined) {
      if (key.escape) return void controller.closeOverlay();
      if (key.upArrow || key.downArrow) return void controller.moveOverlay(key.upArrow ? -1 : 1);
      if (key.tab && !key.shift) return void controller.acceptOverlay(undefined, "tab");
      if (key.ctrl && controller.overlayKey(input)) return;

      if (owner.kind === "picker") {
        if (key.return) return void controller.acceptOverlay(undefined, "enter");
        if (overlay.digits && DIGIT.test(input)) {
          return void controller.acceptOverlay(Number(input) - 1, "pick");
        }
        return;
      }

      if (key.return && !breaksLine(input, key) && !current.draft.endsWith("\\")) {
        controller.acceptOverlay(undefined, "enter");
        return;
      }
    }

    if (key.escape) {
      controller.cancel();
      return;
    }

    // The way back to old lines. In the alternate screen there is no `Ctrl+F`,
    // so this is the only search there is.
    if (key.ctrl && input === "o") {
      controller.openReader();
      return;
    }

    // Scrolling the viewport, which only the fullscreen frame has. In the
    // classic frame the terminal scrolls, and `PgUp` must stay with it.
    //
    // `Ctrl+Home`/`Ctrl+End` rather than bare `Home`/`End`, which belong
    // to the composer.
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
    // With the kitty protocol the chord says `ctrl`; without it, only the byte
    // tells it from Backspace. `Ctrl+W` and `Alt+Backspace` need neither.
    const wordBack =
      (key.backspace && (key.ctrl || key.meta || lastKey.current === CTRL_BACKSPACE)) ||
      (key.ctrl && input === "w");
    if (wordBack) return void edit(deleteWordBackward(caret));
    if (key.backspace) return void edit(backspace(caret));
    if (key.delete) return void edit(deleteForward(caret));

    // A terminal pastes text only, so an image is fetched from the clipboard.
    // `Alt+V` too: Windows Terminal keeps `Ctrl+V` for its own paste.
    if ((key.ctrl || key.meta) && input === "v") return void controller.pasteImage();

    // Control sequences we did not name are dropped rather than typed: an
    // unhandled arrow key would otherwise end up inside the prompt.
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
