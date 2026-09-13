import { useEffect, useMemo, useRef } from "react";
import { Box, Text, useBoxMetrics, useWindowSize } from "ink";
import type { DOMElement } from "ink";
import { ApprovalCard } from "../components/ApprovalCard";
import { Composer } from "../components/Composer";
import { EntryField } from "../components/EntryField";
import { MessageList } from "../components/MessageList";
import { OverlayPanel } from "../components/OverlayPanel";
import { ReaderBar } from "../components/ReaderBar";
import { StatusBar } from "../components/StatusBar";
import type { TuiState, TuiStore } from "../state";
import { tuiTheme } from "../theme";
import { createWrapCache, slice, wrapLine } from "../viewport";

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

export function Fullscreen({ state, store }: FullscreenProps) {
  const window = useWindowSize();
  const viewRef = useRef<DOMElement | null>(null);
  const metrics = useBoxMetrics(viewRef);
  const cache = useRef(createWrapCache());

  const frameRows = Math.max(1, window.rows - FRAME_MARGIN);
  const height = metrics.hasMeasured
    ? metrics.height
    : Math.max(1, frameRows - ROWS_BEFORE_MEASURED);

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
    const settled = cache.current.rows(state.transcript, window.columns);
    const tail = state.pending.flatMap((line) => wrapLine(line, window.columns));
    // Copied only when there is a tail to append: while somebody is typing,
    // this is every keystroke, and the transcript is the whole conversation.
    return slice(tail.length === 0 ? settled : [...settled, ...tail], height, state.scroll);
  }, [state.transcript, state.pending, window.columns, height, state.scroll]);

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
      <Box ref={viewRef} flexDirection="column" flexGrow={1} overflow="hidden">
        <MessageList lines={view.rows} />
      </Box>

      {view.below === 0 ? null : (
        <Text {...tuiTheme.muted}>
          ▼ {view.below} more · End jumps to the bottom
        </Text>
      )}

      {state.viewer === undefined ? (
        <>
          <OverlayPanel state={state} />
          <EntryField state={state} />
          <ApprovalCard state={state} />
          <Composer state={state} />
          <StatusBar state={state} />
        </>
      ) : (
        <ReaderBar state={state} />
      )}
    </Box>
  );
}
