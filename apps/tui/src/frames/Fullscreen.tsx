import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { Box, useBoxMetrics, useWindowSize } from "ink";
import type { DOMElement } from "ink";
import { ApprovalCard } from "../components/ApprovalCard";
import { Composer } from "../components/Composer";
import { EntryField } from "../components/EntryField";
import { Footer } from "../components/Footer";
import { MessageList } from "../components/MessageList";
import { OverlayPanel } from "../components/OverlayPanel";
import { ReaderBar } from "../components/ReaderBar";
import { Scrollbar } from "../components/Scrollbar";
import { TopBar } from "../components/TopBar";
import { glyphsFor } from "../glyphs";
import { highlightRow, selectionRange, type ViewportProbe } from "../selection";
import type { TuiState, TuiStore } from "../state";
import {
  SCROLLBAR_COLUMNS,
  createWrapCache,
  proseWidth,
  slice,
  wrapRows,
} from "../viewport";

/**
 * The frame that owns the screen.
 *
 * Everything here follows from one fact: the alternate screen has no
 * scrollback, so the rows a reader can reach are the rows we draw. That makes
 * the transcript a window rather than a stream, and a window needs three
 * numbers the classic frame never asks for — how tall it is, how tall the
 * content is, and where the window sits.
 *
 * The first comes from Ink. `useBoxMetrics` reports the height the layout
 * actually gave the viewport, which is better than budgeting for the composer,
 * the card and the bar by hand: a card whose summary wraps to three lines
 * changes that budget, and a frame that guessed would clip exactly when
 * somebody is being asked to approve something.
 *
 * The second and third are ours, in `viewport.ts`, and the offset counts from
 * the bottom so that following costs nothing.
 */

export interface FullscreenProps {
  readonly state: TuiState;
  readonly store: TuiStore;
  /**
   * Filled in after every render with what the viewport drew and where, for the
   * mouse to find text by (§8.3.5). A ref rather than state: nothing re-renders
   * when it changes, because nothing on screen depends on it.
   */
  readonly probe?: { current: ViewportProbe | undefined } | undefined;
}

/**
 * What to show before Ink has measured anything. Deliberately an underestimate:
 * too few rows leaves a gap for one frame, too many pushes the composer off the
 * screen, and only one of those is recoverable by looking at it.
 */
const ROWS_BEFORE_MEASURED = 6;

/** Rows of context kept above a revealed line, so a hit is not the top edge. */
const REVEAL_CONTEXT = 2;

/**
 * The frame is one row shorter than the terminal, and that row is not a
 * rounding error — it is what keeps typing responsive.
 *
 * Ink decides a frame is "fullscreen" when it is at least as tall as the
 * viewport, and on Windows every such frame is redrawn by clearing the whole
 * screen and painting it again (`shouldClearTerminalForFrame`: `isWindowsConsole
 * && (wasFullscreen || isFullscreen)`). One row shorter and that path is not
 * taken, so a keystroke costs a diff against the last frame instead of an
 * `ESC[2J` and a screen from scratch.
 *
 * How small that diff is belongs to `incrementalRendering`, which is set where
 * the renderer is mounted (`main.tsx`) and was *not* set when this margin was
 * first measured: without it, "a diff" still means erasing and rewriting every
 * row. The two are worth keeping straight, because each looks like it explains
 * the other's saving.
 */
export const FRAME_MARGIN = 1;

export function Fullscreen({ state, store, probe }: FullscreenProps) {
  const window = useWindowSize();
  const viewRef = useRef<DOMElement | null>(null);
  const metrics = useBoxMetrics(viewRef);
  const cache = useRef(createWrapCache());
  // The rows the offset was last measured against, and at which width.
  const measured = useRef<{ total: number; width: number } | undefined>(undefined);
  const glyphs = glyphsFor(state.glyphs);

  const frameRows = Math.max(1, window.rows - FRAME_MARGIN);
  const height = metrics.hasMeasured
    ? metrics.height
    : Math.max(1, frameRows - ROWS_BEFORE_MEASURED);

  const text = proseWidth(window.columns);
  // Blocks and the composer span everything the scrollbar leaves: a band or a
  // frame that stopped short of the edge would look like a half-drawn window.
  const blockWidth = Math.max(1, window.columns - SCROLLBAR_COLUMNS);

  // The settled transcript is cached and only ever appended to; the live tail
  // is re-wrapped every frame, which is free because it is one block.
  //
  // Under `useMemo` for a reason that outlives the arithmetic: `useBoxMetrics`
  // sets state from an effect that runs after every render, so Ink commits this
  // component twice per keystroke (measured). The second pass changes nothing,
  // and memoising here is what makes it cheap — the same `rows` array comes
  // back, so the memoised `MessageList` below bails out and Yoga finds a clean
  // subtree instead of a screenful of new nodes.
  const view = useMemo(() => {
    const settled = cache.current.rows(state.transcript, text);
    // Numbered after the transcript, so a selection can reach into the tail
    // with the same kind of place it uses everywhere else.
    const tail = state.pending.flatMap((line, index) =>
      wrapRows(line.text, line.role, text, undefined, state.transcript.length + index),
    );
    // Copied only when there is a tail to append: while somebody is typing,
    // this is every keystroke, and the transcript is the whole conversation.
    const rows = tail.length === 0 ? settled : [...settled, ...tail];
    // Scrolled up, rows added or taken below move the window by as much, since
    // the offset counts from the bottom. A new width re-wraps, it adds nothing.
    const before = measured.current;
    const moved = before !== undefined && before.width === text ? rows.length - before.total : 0;
    const scroll = state.scroll > 0 ? Math.max(0, state.scroll + moved) : 0;
    return { ...slice(rows, height, scroll), scroll };
  }, [state.transcript, state.pending, text, height, state.scroll]);

  // A layout effect, so no key can read the old offset in between: the wheel
  // would scroll from where the window no longer is.
  useLayoutEffect(() => {
    measured.current = { total: view.total, width: text };
    if (view.scroll !== state.scroll) store.update({ scroll: view.scroll });
  }, [view, text, state.scroll, store]);

  // Keyed on the selection itself, so a keystroke with nothing selected hands
  // `MessageList` the same `undefined` and its memo holds.
  const marks = useMemo(() => {
    const range = state.selection === undefined ? undefined : selectionRange(state.selection);
    return range === undefined ? undefined : view.rows.map((row) => highlightRow(row, range));
  }, [state.selection, view.rows]);

  const top = state.viewer === undefined ? 1 : 0;
  useEffect(() => {
    if (probe !== undefined) probe.current = { rows: view.rows, top, height };
  });

  // Reported back so the keys can page by a screen and stop at the top. Written
  // from an effect, not during render: the store notifies subscribers, and a
  // component that notified while rendering would be asking React to re-enter
  // itself.
  useEffect(() => {
    const maxScroll = Math.max(0, view.total - height);
    const ready = metrics.hasMeasured || state.frameReady === true;
    if (
      state.viewportRows === height &&
      state.maxScroll === maxScroll &&
      state.frameReady === ready
    ) {
      return;
    }
    store.update({ viewportRows: height, maxScroll, frameReady: ready });
  }, [
    view.total,
    height,
    metrics.hasMeasured,
    state.viewportRows,
    state.maxScroll,
    state.frameReady,
    store,
  ]);

  // A search hit is a transcript line, and only this side can say which row
  // that is. Cleared once obeyed, which is what lets the same line be asked
  // for again after somebody has scrolled away from it.
  useEffect(() => {
    if (state.reveal === undefined) return;
    const top = Math.max(0, cache.current.rowOf(state.reveal) - REVEAL_CONTEXT);
    const hidden = Math.max(0, view.total - height);
    store.update({
      scroll: Math.max(0, Math.min(hidden, view.total - height - top)),
      reveal: undefined,
    });
  }, [state.reveal, view.total, height, store]);

  return (
    <Box flexDirection="column" height={frameRows}>
      {state.viewer === undefined ? <TopBar state={state} width={window.columns} /> : null}

      {/*
        The one thing that gives ground. Everything else keeps its rows, so a
        tall card takes them from the conversation rather than from Yoga, which
        shrinks Text nodes into each other rather than clipping them.
      */}
      <Box flexGrow={1} flexShrink={1} minHeight={0}>
        {/* Short conversations sit at the bottom, where the next one starts. */}
        <Box
          ref={viewRef}
          flexDirection="column"
          flexGrow={1}
          justifyContent="flex-end"
          overflow="hidden"
        >
          <MessageList rows={view.rows} width={blockWidth} glyphs={glyphs} marks={marks} />
        </Box>
        <Scrollbar total={view.total} height={height} above={view.above} glyphs={glyphs} />
      </Box>

      {state.viewer === undefined ? (
        <Box flexDirection="column" flexShrink={0} width={blockWidth}>
          <OverlayPanel state={state} />
          <EntryField state={state} />
          <ApprovalCard state={state} />
          <Composer state={state} width={blockWidth} glyphs={glyphs} />
          <Footer state={state} />
        </Box>
      ) : (
        <Box flexShrink={0}>
          <ReaderBar state={state} />
        </Box>
      )}
    </Box>
  );
}
