import sliceAnsi from "slice-ansi";
import stringWidth from "string-width";
import { stripAnsi } from "@wraith-ai/ui-kit";
import type { TranscriptLine } from "./state";
import { ACCENT_COLUMNS, BLOCK_PAD, type Row } from "./viewport";

/**
 * Text chosen with the mouse, as places in the transcript rather than cells on
 * the screen (§8.3.5).
 *
 * The difference is the whole feature. A terminal selecting cells copies the
 * accent bar, the pad and the scrollbar, and breaks every paragraph at every
 * row it wrapped to — which is what holding Shift gives today. A place in the
 * text copies the text: the chrome was never in it, and a paragraph is one line.
 *
 * It is cheap here because the transcript only grows at its end, so a place in
 * it means the same thing for as long as the session lasts, and because every
 * drawn row knows the line and the offset it was wrapped from (`viewport.ts`).
 */

/** A place between two characters: which line, and how far into its plain text. */
export interface TextPoint {
  readonly line: number;
  readonly offset: number;
}

/** What one press covers — a character, a word or a line. */
export interface Span {
  readonly start: TextPoint;
  readonly end: TextPoint;
}

export type SelectionUnit = "character" | "word" | "line";

export interface Selection {
  /**
   * What the press landed on, kept whole: dragging back from a double-clicked
   * word keeps the word, as it does in every terminal.
   */
  readonly anchor: Span;
  /** What the pointer is over now. */
  readonly focus: Span;
  readonly unit: SelectionUnit;
  /** A character press that never moved is a click, not a selection. */
  readonly moved: boolean;
  /** Whether the button is still down. */
  readonly dragging: boolean;
}

export interface SelectionRange {
  readonly start: TextPoint;
  readonly end: TextPoint;
}

/** Where a row's text begins: after the accent bar and the pad (`MessageList`). */
export const TEXT_COLUMN = ACCENT_COLUMNS + BLOCK_PAD;

export function comparePoints(a: TextPoint, b: TextPoint): number {
  return a.line !== b.line ? a.line - b.line : a.offset - b.offset;
}

/**
 * What a selection covers, start before end, or nothing.
 *
 * Forward, it runs from the anchor's start to the end of the cell under the
 * pointer; backward, from the start of that cell to the anchor's end. Either
 * way both ends include what they sit on, which is how a drag reads.
 */
export function selectionRange(selection: Selection): SelectionRange | undefined {
  if (selection.unit === "character" && !selection.moved) return undefined;

  const forward = comparePoints(selection.focus.start, selection.anchor.start) >= 0;
  const start = forward ? selection.anchor.start : selection.focus.start;
  const end = forward ? selection.focus.end : selection.anchor.end;
  return comparePoints(start, end) < 0 ? { start, end } : undefined;
}

// Grapheme by grapheme, so an emoji or a letter with its accent is one cell and
// cannot be cut in half by a selection that ends on it.
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function plain(line: TranscriptLine | undefined): string {
  return line === undefined ? "" : stripAnsi(line.text);
}

/**
 * The cell under a column of a drawn row, as a span of the line's text.
 *
 * Left of the text — the accent bar, the pad — is the row's start, and right of
 * it is the row's end. Measured with `string-width`, so a wide character
 * occupies both of its columns. Nothing lands inside a line's `lead`.
 */
export function cellAt(row: Row, lines: readonly TranscriptLine[], column: number): Span {
  if (row.whole === true) return wholeLine(lines, row.line);
  const text = stripAnsi(row.text);
  const target = column - TEXT_COLUMN;

  let from = text.length;
  let to = text.length;
  if (target < 0) {
    from = 0;
    to = 0;
  } else {
    let used = 0;
    for (const { segment, index } of graphemes.segment(text)) {
      const width = stringWidth(segment);
      if (target < used + width) {
        from = index;
        to = index + segment.length;
        break;
      }
      used += width;
    }
  }

  const lead = lines[row.line]?.lead ?? 0;
  const place = (offset: number): TextPoint => ({
    line: row.line,
    offset: Math.max(lead, row.start + offset),
  });
  return { start: place(from), end: place(to) };
}

/**
 * A row of a table as one piece. Its cells wrap inside their columns, so a row
 * on the screen is not a slice of the line's text and an offset into it would
 * point nowhere (§8.1); copying it gives the row as it reads at full width.
 */
function wholeLine(lines: readonly TranscriptLine[], line: number): Span {
  const at = (offset: number): TextPoint => ({ line, offset });
  return { start: at(lines[line]?.lead ?? 0), end: at(plain(lines[line]).length) };
}

/**
 * A double click takes the run the cell belongs to — characters that are not
 * white space, so a path or a URL comes whole, as it does in iTerm2 and in
 * Claude Code. A triple click takes the line.
 */
export function spanFor(
  unit: SelectionUnit,
  lines: readonly TranscriptLine[],
  cell: Span,
): Span {
  if (unit === "character") return cell;

  const line = cell.start.line;
  const text = plain(lines[line]);
  const lead = lines[line]?.lead ?? 0;
  const at = (offset: number): TextPoint => ({ line, offset });

  if (unit === "line" || lines[line]?.table !== undefined) return { start: at(lead), end: at(text.length) };

  const offset = cell.start.offset;
  if (offset >= text.length) return cell;

  const space = /\s/;
  const kind = space.test(text[offset] ?? "");
  let start = offset;
  let end = offset;
  while (start > lead && space.test(text[start - 1] ?? "") === kind) start -= 1;
  while (end < text.length && space.test(text[end] ?? "") === kind) end += 1;
  return { start: at(start), end: at(end) };
}

/**
 * The text a range covers, the way it should land in a clipboard.
 *
 * One line per logical line — a wrapped paragraph comes back whole — with each
 * line's `lead` and trailing white space dropped. Trailing space is the pad
 * that fills a band or a code block to its edge, never something anybody meant
 * to copy.
 */
export function selectedText(lines: readonly TranscriptLine[], range: SelectionRange): string {
  const parts: string[] = [];

  for (let index = range.start.line; index <= range.end.line; index += 1) {
    const line = lines[index];
    if (line === undefined) break;

    const text = plain(line);
    const lead = line.lead ?? 0;
    const from = Math.max(lead, index === range.start.line ? range.start.offset : 0);
    const to = index === range.end.line ? range.end.offset : text.length;
    parts.push(text.slice(from, Math.max(from, to)).trimEnd());
  }

  return parts.join("\n");
}

/**
 * How much of a drawn row a range covers, in the row's own offsets.
 *
 * `through` means the range runs on past the end of the line this row closes —
 * the newline is selected, so the frame paints one cell beyond the text. Without
 * it an empty line inside a selection looks like a gap in it.
 */
export interface Highlight {
  readonly from: number;
  readonly to: number;
  readonly through: boolean;
}

export function highlightRow(row: Row, range: SelectionRange): Highlight | undefined {
  if (row.line < range.start.line || row.line > range.end.line) return undefined;

  // A table row is selected whole, so every screen row it takes is lit whole.
  if (row.whole === true) {
    return {
      from: row.lead ?? 0,
      to: stripAnsi(row.text).length,
      through: row.last && row.line < range.end.line,
    };
  }

  const rowEnd = row.start + stripAnsi(row.text).length;
  const startOffset = row.line === range.start.line ? range.start.offset : 0;
  const endOffset = row.line === range.end.line ? range.end.offset : Number.POSITIVE_INFINITY;

  // Starts on a later row of this line, or ended on an earlier one.
  if (startOffset > rowEnd || (startOffset === rowEnd && !row.last)) return undefined;
  if (endOffset < row.start) return undefined;

  const from = Math.max(startOffset, row.start);
  const to = Math.min(endOffset, rowEnd);
  const through = row.last && row.line < range.end.line;
  if (from >= to && !through) return undefined;

  return { from: from - row.start, to: Math.max(from, to) - row.start, through };
}

/**
 * A painted row with its selected part drawn between `open` and `close`.
 *
 * The selected text goes in without its own colour: its spans close with a
 * full reset, which would switch the inverse off halfway through. Offsets are
 * turned into columns first, because `slice-ansi` — the code Ink clips its own
 * frames with — cuts by what is visible, not by string index.
 */
export function paintHighlight(text: string, mark: Highlight, open: string, close: string): string {
  const bare = stripAnsi(text);
  const fromColumn = stringWidth(bare.slice(0, mark.from));
  const toColumn = stringWidth(bare.slice(0, mark.to));
  const chosen = `${bare.slice(mark.from, mark.to)}${mark.through ? " " : ""}`;
  const after = toColumn >= stringWidth(bare) ? "" : sliceAnsi(text, toColumn);
  return `${sliceAnsi(text, 0, fromColumn)}${open}${chosen}${close}${after}`;
}

/**
 * Where the transcript is on screen, as the frame last drew it.
 *
 * Only the frame knows the rows it drew and where its viewport sits, and only
 * the keys need to ask. Written by the frame after every render and read on a
 * mouse event — not kept in the store, where it would cost a second frame for
 * every frame of a streaming answer (§8.3.5).
 */
export interface ViewportProbe {
  readonly rows: readonly Row[];
  /** The screen row the viewport begins at. */
  readonly top: number;
  /** Rows the viewport has, drawn on or not. */
  readonly height: number;
}

export function insideViewport(probe: ViewportProbe, screenRow: number): boolean {
  return screenRow >= probe.top && screenRow < probe.top + probe.height;
}

/**
 * The drawn row a screen row points at, clamped into the rows there are. A
 * short transcript sits at the bottom of its viewport, so the empty rows above
 * it belong to its first line.
 */
export function rowAt(probe: ViewportProbe, screenRow: number): Row | undefined {
  if (probe.rows.length === 0) return undefined;
  const first = probe.top + probe.height - probe.rows.length;
  const index = Math.min(Math.max(screenRow - first, 0), probe.rows.length - 1);
  return probe.rows[index];
}
