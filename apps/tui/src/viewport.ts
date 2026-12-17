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
 * Slicing needs the row count before Ink has laid the transcript out, so this
 * wraps with `wrap-ansi`, the library Ink wraps with: both frames break lines
 * in the same places. The cache is append-only: a turn adds lines at the end
 * and never rewrites the ones above. A width change discards all of it.
 */

/** Floor for prose width: below it, wrapping puts one word on each row. */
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
 * A wrapped screen row: the same shape as a line, with the role carried over,
 * and where it came from, so a click on it can be a place in the text.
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
   * takes the line whole.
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
  /** Rows hidden below. Zero means we are at the bottom, so follow applies. */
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
  let first: TranscriptLine | undefined;
  let rows: Row[] = [];
  let starts: number[] = [];

  return {
    rows(lines, nextWidth) {
      // A transcript only grows, but the frame can be handed another one: the
      // next conversation, or an agent's, which may well be the longer.
      if (nextWidth !== width || lines.length < consumed || lines[0] !== first) {
        width = nextWidth;
        first = lines[0];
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
 * Wraps one logical line into the rows it occupies.
 *
 * An empty line still takes one row: dropping it would close up the paragraph
 * break. Words longer than the column are broken (`hard: true`) rather than
 * overflowing.
 */
export function wrapLine(line: string, width: number): string[] {
  if (width <= 0) return [line];
  if (line === "") return [""];
  return wrapAnsi(line, width, { hard: true, trim: false }).split("\n");
}

/**
 * Wraps like `wrapLine`, with `role` and `line` on every row, and `right`
 * on the first. `start` is the sum of the stripped lengths of the rows before
 * it: with `trim: false`, the rows of a line, joined, are the line. A wrap that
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
 * A line's rows at a width: wrapped, or, for a table row, fitted, since
 * wrapping scatters the columns. The table is laid out at the width less the
 * line's `lead`, which every row keeps.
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
// its own frames with, so both cut alike.
export function fitWidth(line: string, columns: number): string {
  if (columns <= 0) return "";
  if (stringWidth(line) <= columns) return line;
  if (columns === 1) return "…";
  return `${sliceAnsi(line, 0, columns - 1)}…`;
}

// The band is painted onto the line itself: `padTo` pads the line to fill it.
export function padTo(line: string, columns: number): string {
  const width = stringWidth(line);
  return width >= columns ? line : line + " ".repeat(columns - width);
}

/** Where the scrollbar's thumb sits, in rows. */
export interface Thumb {
  readonly start: number;
  readonly size: number;
}

// Whole rows, not sub-cell positions: a thumb that never reaches the bottom
// says there is more when there is not.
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
 * `offset` counts rows *from the bottom*. A transcript that grows while the
 * offset stays zero keeps showing its newest rows, with no scroll position to
 * update. Any other offset has to move by what arrives below it, which the
 * frame does, except across a width change: a re-wrap makes the number mean a
 * different place.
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
