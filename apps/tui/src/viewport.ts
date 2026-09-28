import sliceAnsi from "slice-ansi";
import stringWidth from "string-width";
import wrapAnsi from "wrap-ansi";
import { stripAnsi } from "@wraith-ai/ui-kit";
import type { TranscriptLine, TranscriptRole } from "./state";

/**
 * Turning a growing list of logical lines into the rows a screen shows.
 *
 * The fullscreen frame cannot lean on Ink the way the classic one does. Ink
 * wraps every `<Text>` it lays out, which is enough when the terminal owns the
 * scrolling — but a viewport has to know *how many rows* the transcript
 * occupies before it can slice it, and Ink only knows that after layout.
 *
 * So we wrap with the same library Ink wraps with. That is the whole reason
 * `wrap-ansi` is a dependency here rather than forty lines of escape-aware
 * string walking: the two frames must break lines in the same places, and the
 * cheapest way to guarantee that is to ask the same code. It is already
 * installed — Ink brings it — so this adds a name to `package.json` and nothing
 * to the tree.
 *
 * The cache is append-only because the transcript is (§M7, session 1, note 9):
 * a turn adds lines at the end and never rewrites the ones above, so a redraw
 * wraps what arrived since the last one. A width change throws the lot away —
 * that is grok-build's `invalidate_width_caches`, and their note next to it is
 * the reason the source lines are kept rather than the wrapped ones: re-deriving
 * a wrap per width is cheap, re-deriving it from nothing is `O(the whole
 * conversation)`.
 */

/**
 * Prose fills the terminal, less the chrome. There used to be a cap at a
 * hundred columns for readability; on a wide window it left the conversation
 * sitting in the left half of the screen, which reads worse than a long line.
 * The floor exists because wrapping below it produces one word per row.
 */
const MIN_WIDTH = 20;

// `┃│pad│content│pad│ │bar` — the accent column stays reserved even when a
// block paints nothing in it, or content shifts as the roles change.
export const ACCENT_COLUMNS = 1;
export const BLOCK_PAD = 2;
export const SCROLLBAR_COLUMNS = 2;
export const CHROME_COLUMNS = ACCENT_COLUMNS + BLOCK_PAD * 2 + SCROLLBAR_COLUMNS;

/** Prose width inside the fullscreen frame: the terminal, less the chrome. */
export function proseWidth(columns: number): number {
  if (!Number.isFinite(columns) || columns <= 0) return 80;
  return Math.max(MIN_WIDTH, columns - CHROME_COLUMNS);
}

/**
 * A wrapped screen row: the same shape as a line, with the role carried over —
 * and with where it came from, which is what lets a click on the screen become
 * a place in the text (§8.3.5).
 */
export interface Row extends TranscriptLine {
  /** The logical line it was wrapped from, as an index into what was wrapped. */
  readonly line: number;
  /** Where in that line, colour stripped, this row begins. */
  readonly start: number;
  /** Whether it is the line's last row — the one a newline follows. */
  readonly last: boolean;
  /**
   * A row of a fitted table: not a slice of its line's text, so a selection
   * takes the line whole (§8.1).
   */
  readonly whole?: boolean | undefined;
}

export interface Slice<T = Row> {
  /** Exactly the rows to draw, top to bottom. Never longer than `height`. */
  readonly rows: readonly T[];
  /** How many rows the whole transcript takes at this width. */
  readonly total: number;
  /** Rows hidden above the slice. Zero means the top is on screen. */
  readonly above: number;
  /** Rows hidden below. Zero means we are at the bottom, so follow is honest. */
  readonly below: number;
}

export interface WrapCache {
  rows(lines: readonly TranscriptLine[], width: number): readonly Row[];
  /**
   * The first screen row of a logical line, as of the last `rows()` call. What
   * turns a search hit — which is a transcript line — into a scroll offset.
   */
  rowOf(line: number): number;
}

export function createWrapCache(): WrapCache {
  let width = -1;
  let consumed = 0;
  let rows: Row[] = [];
  let starts: number[] = [];

  return {
    rows(lines, nextWidth) {
      // A shrinking transcript is not something the app does, but a cache that
      // trusts an index it never checks is how a frame ends up showing the
      // previous conversation's lines.
      if (nextWidth !== width || lines.length < consumed) {
        width = nextWidth;
        consumed = 0;
        rows = [];
        starts = [];
      }

      for (let index = consumed; index < lines.length; index += 1) {
        const line = lines[index];
        starts.push(rows.length);
        if (line === undefined) continue;
        rows.push(...rowsOf(line, width, index));
      }
      consumed = lines.length;

      return rows;
    },

    rowOf(line) {
      if (line <= 0) return 0;
      return starts[line] ?? rows.length;
    },
  };
}

/**
 * One logical line to the rows it occupies.
 *
 * An empty line still takes a row — it is a paragraph break, and dropping it
 * would close up the spacing the markdown renderer put there on purpose.
 * `hard: true` breaks words longer than the column, because a path or a URL
 * that overflows silently is worse than one broken in an obvious place.
 */
export function wrapLine(line: string, width: number): string[] {
  if (width <= 0) return [line];
  if (line === "") return [""];
  return wrapAnsi(line, width, { hard: true, trim: false }).split("\n");
}

/**
 * The same, with the block a row belongs to carried onto every row it takes.
 * Anything pinned right stays on the row that opened the line.
 *
 * Offsets are sums of the stripped rows because `trim: false` gives back every
 * character it was handed: the rows of a line, joined, are the line (§8.3.5).
 * Measured before this was written, and held by a test, because a wrap that
 * dropped the space it broke on would shift every selection after it by one.
 */
export function wrapRows(
  text: string,
  role: TranscriptRole,
  width: number,
  right?: string | undefined,
  line = 0,
): Row[] {
  const wrapped = wrapLine(text, width);
  let start = 0;

  return wrapped.map((row, index) => {
    const at = start;
    start += stripAnsi(row).length;
    return {
      text: row,
      role,
      ...(index === 0 && right !== undefined ? { right } : {}),
      line,
      start: at,
      last: index === wrapped.length - 1,
    };
  });
}

/**
 * A line's rows at a width: wrapped, or — for a row of a table — fitted, since
 * wrapping a table's rows is exactly what scattered its columns (§8.1). The
 * table is laid out at the width less the line's lead, which every row keeps.
 */
export function rowsOf(line: TranscriptLine, width: number, index: number): Row[] {
  if (line.table === undefined) return wrapRows(line.text, line.role, width, line.right, index);

  const lead = line.lead ?? 0;
  const head = line.text.slice(0, lead);
  const fitted = line.table.block.fit(Math.max(1, width - lead))[line.table.row] ?? [];
  return fitted.map((text, at) => ({
    text: `${at === 0 ? head : " ".repeat(lead)}${text}`,
    role: line.role,
    lead,
    line: index,
    start: 0,
    last: at === fitted.length - 1,
    whole: true,
  }));
}

// `slice` would cut inside an escape sequence; `slice-ansi` is what Ink clips
// its own frames with, so this is the same code rather than a second opinion.
export function fitWidth(line: string, columns: number): string {
  if (columns <= 0) return "";
  if (stringWidth(line) <= columns) return line;
  if (columns === 1) return "…";
  return `${sliceAnsi(line, 0, columns - 1)}…`;
}

// The band is painted onto the line itself: a coloured `<Box>` would cost a box
// per block and a pass to find where the blocks are.
export function padTo(line: string, columns: number): string {
  const width = stringWidth(line);
  return width >= columns ? line : line + " ".repeat(columns - width);
}

/** Where the scrollbar's thumb sits, in rows. */
export interface Thumb {
  readonly start: number;
  readonly size: number;
}

// Integer rows, not sub-cell: a thumb that never quite reaches the bottom says
// "there is more" when there is not, and that matters more than smoothness.
export function thumb(total: number, height: number, above: number): Thumb {
  if (height <= 0 || total <= height) return { start: 0, size: height };

  const size = Math.max(1, Math.round((height * height) / total));
  const travel = height - size;
  const hidden = total - height;
  const start = hidden <= 0 ? 0 : Math.round((above / hidden) * travel);

  return { start: Math.max(0, Math.min(travel, start)), size };
}

/**
 * The window onto the wrapped rows.
 *
 * `offset` counts rows *from the bottom*, not from the top, and that is the
 * whole trick that makes following free: a transcript that grows while the
 * offset stays zero keeps showing the newest rows without anybody recomputing
 * a scroll position. Any other offset has to move by what arrives below it,
 * which the frame does (§M7.6, point 9) — except across a width change, where
 * a re-wrap makes the number mean a different place, as grok-build says next
 * to the same decision.
 */
export function slice<T>(
  rows: readonly T[],
  height: number,
  offset: number,
): Slice<T> {
  const total = rows.length;
  const visible = Math.max(0, height);
  if (visible === 0) return { rows: [], total, above: total, below: 0 };

  const hidden = Math.max(0, total - visible);
  const below = Math.min(Math.max(0, offset), hidden);
  const above = hidden - below;

  return {
    rows: rows.slice(above, above + visible),
    total,
    above,
    below,
  };
}
