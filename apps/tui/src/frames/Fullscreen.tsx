import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { Box, useBoxMetrics, useWindowSize } from "ink";
import type { DOMElement } from "ink";
import { ActivityLine } from "../components/ActivityLine";
import { AgentBar } from "../components/AgentBar";
import { ApprovalCard } from "../components/ApprovalCard";
import { Composer } from "../components/Composer";
import { EntryField } from "../components/EntryField";
import { Footer } from "../components/Footer";
import { MessageList } from "../components/MessageList";
import { OverlayPanel } from "../components/OverlayPanel";
import { ReaderBar } from "../components/ReaderBar";
import { Scrollbar } from "../components/Scrollbar";
import { TopBar } from "../components/TopBar";
import { GLYPHS } from "../glyphs";
import { highlightRow, selectionRange, type ViewportProbe } from "../selection";
import { type TuiState, type TuiStore, onScreen } from "../state";
import {
  SCROLLBAR_COLUMNS,
  createWrapCache,
  proseWidth,
  rowsOf,
  slice,
} from "../viewport";

/**
 * The frame that owns the screen. The alternate screen has no scrollback, so
 * this frame draws only the rows a reader can reach. The height comes from
 * Ink's `useBoxMetrics`: a hand budget clips when a card wraps. The row count
 * and the offset come from `viewport.ts`; the offset counts from the bottom,
 * so following costs nothing.
 */

export interface FullscreenProps {
  readonly state: TuiState;
  readonly store: TuiStore;
  /**
   * Set after every render with the rows drawn and where, for the mouse to find
   * text by. A ref, not state: writing it does not re-render anything.
   */
  readonly probe?: { current: ViewportProbe | undefined } | undefined;
}

/**
 * Rows shown before Ink has measured. An underestimate: too many pushes the
 * composer off the screen, and too few leaves a gap for one frame.
 */
const ROWS_BEFORE_MEASURED = 6;

/** Rows of context kept above a revealed line, so a hit is not the top edge. */
const REVEAL_CONTEXT = 2;

/**
 * The frame is one row shorter than the terminal. At full height, Ink clears
 * the whole screen on every frame, on Windows.
 */
export const FRAME_MARGIN = 1;

export function Fullscreen({ state, store, probe }: FullscreenProps) {
  const window = useWindowSize();
  const viewRef = useRef<DOMElement | null>(null);
  const metrics = useBoxMetrics(viewRef);
  const cache = useRef(createWrapCache());
  // The rows the offset was last measured against, and at which width.
  const measured = useRef<{ total: number; width: number; source: string | undefined } | undefined>(
    undefined,
  );

  const frameRows = Math.max(1, window.rows - FRAME_MARGIN);
  const height = metrics.hasMeasured
    ? metrics.height
    : Math.max(1, frameRows - ROWS_BEFORE_MEASURED);

  const text = proseWidth(window.columns);
  // Blocks and the composer span everything the scrollbar leaves: a band or a
  // frame that stopped short of the edge would look like a half-drawn window.
  const blockWidth = Math.max(1, window.columns - SCROLLBAR_COLUMNS);

  // The settled transcript is cached and only appended to; the live tail is
  // re-wrapped every frame, which is cheap because it is one block. `useMemo`
  // is required: `useBoxMetrics` sets state from an effect, so Ink commits this
  // component twice per keystroke, and the same `rows` array must come back so
  // the memoised `MessageList` bails out.
  const { transcript, pending } = onScreen(state);
  // The agent watched, if any: rows counted for one transcript move nothing in another.
  const source = state.agentView?.id;
  const view = useMemo(() => {
    const settled = cache.current.rows(transcript, text);
    // Numbered after the transcript, so a selection can reach into the tail
    // with the same kind of place it uses everywhere else.
    const tail = pending.flatMap((line, index) => rowsOf(line, text, transcript.length + index));
    // Copied only when there is a tail to append: while somebody is typing,
    // this is every keystroke, and the transcript is the whole conversation.
    const rows = tail.length === 0 ? settled : [...settled, ...tail];
    // Scrolled up, rows added or taken below move the window by as much, since
    // the offset counts from the bottom. A new width re-wraps, it adds nothing.
    const before = measured.current;
    const moved =
      before !== undefined && before.width === text && before.source === source
        ? rows.length - before.total
        : 0;
    const scroll = state.scroll > 0 ? Math.max(0, state.scroll + moved) : 0;
    return { ...slice(rows, height, scroll), scroll };
  }, [transcript, pending, source, text, height, state.scroll]);

  // A layout effect, so no key can read the old offset in between: the wheel
  // would scroll from where the window no longer is.
  useLayoutEffect(() => {
    measured.current = { total: view.total, width: text, source };
    if (view.scroll !== state.scroll) store.update({ scroll: view.scroll });
  }, [view, text, source, state.scroll, store]);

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

  // Reported back so the keys can page by a screen and stop at the top.
  // Written from an effect: notifying subscribers in render re-enters React.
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

  // A search hit is a transcript line, mapped to a row here. Cleared once
  // obeyed, so the same line can be asked for again.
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
        Only the conversation shrinks. A tall card takes its rows from it, since
        Yoga squashes Text nodes into each other instead of clipping them.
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
          <MessageList rows={view.rows} width={blockWidth} glyphs={GLYPHS} marks={marks} />
        </Box>
        <Scrollbar total={view.total} height={height} above={view.above} glyphs={GLYPHS} />
      </Box>

      {state.viewer === undefined ? (
        <Box flexDirection="column" flexShrink={0} width={blockWidth}>
          <OverlayPanel state={state} />
          <EntryField state={state} />
          <ApprovalCard state={state} />
          <ActivityLine state={state} />
          {/* Watching is not talking: what is typed here would go to the session's agent. */}
          {state.agentView === undefined ? (
            <Composer state={state} width={blockWidth} glyphs={GLYPHS} />
          ) : (
            <AgentBar state={state} width={blockWidth} />
          )}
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
