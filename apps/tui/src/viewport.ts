import wrapAnsi from "wrap-ansi";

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
 * Prose is wrapped to this at most.
 *
 * Wide terminals make wide paragraphs, and a paragraph the eye has to track
 * across two hundred columns is harder to read than the same words in eighty.
 * The floor exists because wrapping below it produces one word per line.
 *
 * This used to be decided once, when the front end started, and baked into the
 * lines themselves. It is applied at paint time now: the cap has to survive a
 * resize, and a line that was wrapped at startup cannot be unwrapped.
 */
const MAX_WIDTH = 100;
const MIN_WIDTH = 40;

export function textWidth(columns: number): number {
  if (!Number.isFinite(columns) || columns <= 0) return 80;
  return Math.max(MIN_WIDTH, Math.min(columns - 1, MAX_WIDTH));
}

export interface Slice {
  /** Exactly the rows to draw, top to bottom. Never longer than `height`. */
  readonly rows: readonly string[];
  /** How many rows the whole transcript takes at this width. */
  readonly total: number;
  /** Rows hidden above the slice. Zero means the top is on screen. */
  readonly above: number;
  /** Rows hidden below. Zero means we are at the bottom, so follow is honest. */
  readonly below: number;
}

export interface WrapCache {
  rows(lines: readonly string[], width: number): readonly string[];
  /**
   * The first screen row of a logical line, as of the last `rows()` call. What
   * turns a search hit — which is a transcript line — into a scroll offset.
   */
  rowOf(line: number): number;
}

export function createWrapCache(): WrapCache {
  let width = -1;
  let consumed = 0;
  let rows: string[] = [];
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
        starts.push(rows.length);
        rows.push(...wrapLine(lines[index] ?? "", width));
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
 * The window onto the wrapped rows.
 *
 * `offset` counts rows *from the bottom*, not from the top, and that is the
 * whole trick that makes following free: a transcript that grows while the
 * offset stays zero keeps showing the newest rows without anybody recomputing
 * a scroll position. It is also why a width change drops the offset — after a
 * re-wrap the number means a different place, which grok-build says out loud
 * next to the same decision.
 */
export function slice(
  rows: readonly string[],
  height: number,
  offset: number,
): Slice {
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
