import { describe, expect, test } from "bun:test";
import { createWrapCache, slice, textWidth, wrapLine } from "../src/viewport";

/**
 * The arithmetic behind the fullscreen frame.
 *
 * All of it is pure, which is the point: a viewport that could only be checked
 * by looking at a terminal would be checked by looking at a terminal, and the
 * off-by-one that hides the newest line is exactly the kind nobody sees.
 */

const ESC = String.fromCharCode(27);
const RED = `${ESC}[31m`;
const CLOSE = `${ESC}[39m`;

describe("wrapping one logical line", () => {
  test("an empty line still takes a row", () => {
    // It is a paragraph break. Dropping it closes up spacing the markdown
    // renderer put there deliberately.
    expect(wrapLine("", 10)).toEqual([""]);
  });

  test("colour survives the break", () => {
    const rows = wrapLine(`${RED}one two three${CLOSE}`, 7);

    expect(rows.length).toBeGreaterThan(1);
    // Every row re-opens the colour and closes it, or the rest of the screen
    // below a wrapped red line would be red.
    for (const row of rows) {
      expect(row).toContain(RED);
      expect(row).toContain(CLOSE);
    }
  });

  test("a word longer than the column is broken rather than left to overflow", () => {
    expect(wrapLine("supercalifragilistic", 8)).toEqual([
      "supercal",
      "ifragili",
      "stic",
    ]);
  });

  test("no width means no wrapping, which is how the transcript is stored", () => {
    expect(wrapLine("one two three", 0)).toEqual(["one two three"]);
  });
});

describe("the reading width", () => {
  test("a wide terminal is capped, a narrow one has a floor", () => {
    expect(textWidth(200)).toBe(100);
    expect(textWidth(10)).toBe(40);
  });

  test("a terminal that does not say falls back rather than wrapping to zero", () => {
    expect(textWidth(0)).toBe(80);
    expect(textWidth(Number.NaN)).toBe(80);
  });
});

describe("the wrap cache", () => {
  const lines = ["one two three four", "five six", ""];

  test("appending wraps only what arrived, and agrees with wrapping the lot", () => {
    const cache = createWrapCache();

    cache.rows(lines.slice(0, 1), 8);
    const incremental = cache.rows(lines, 8);
    const fromScratch = createWrapCache().rows(lines, 8);

    expect(incremental).toEqual(fromScratch);
  });

  test("a width change throws the wrap away instead of reusing it", () => {
    const cache = createWrapCache();

    const narrow = [...cache.rows(lines, 8)];
    const wide = cache.rows(lines, 40);

    expect(wide).not.toEqual(narrow);
    expect(wide).toEqual(createWrapCache().rows(lines, 40));
  });

  /**
   * The transcript only grows (§M7, session 1, note 9), so this is a guard
   * against a future that forgets: a cache trusting an index it never checks is
   * how a frame ends up drawing the previous conversation.
   */
  test("a shorter list is rebuilt rather than sliced from the old one", () => {
    const cache = createWrapCache();

    cache.rows(["aaa", "bbb", "ccc"], 10);

    expect(cache.rows(["zzz"], 10)).toEqual(["zzz"]);
  });

  /**
   * What a search hit is worth. `findMatches` answers in transcript lines and
   * the viewport scrolls in screen rows, so a wrapped line above the hit has to
   * count for every row it took — the off-by-several that lands the reader
   * somewhere near the answer rather than on it.
   */
  test("a line's row accounts for everything wrapped above it", () => {
    const cache = createWrapCache();

    // "one two three four" takes three rows at eight columns, "five six" one.
    cache.rows(lines, 8);

    expect(cache.rowOf(0)).toBe(0);
    expect(cache.rowOf(1)).toBe(3);
    expect(cache.rowOf(2)).toBe(4);
  });

  test("a line past the end is the end, not a crash", () => {
    const cache = createWrapCache();
    const rows = cache.rows(lines, 8);

    expect(cache.rowOf(-1)).toBe(0);
    expect(cache.rowOf(99)).toBe(rows.length);
  });

  test("the same line moves when the width changes", () => {
    const cache = createWrapCache();

    cache.rows(lines, 8);
    const narrow = cache.rowOf(1);
    cache.rows(lines, 40);

    expect(cache.rowOf(1)).toBeLessThan(narrow);
  });
});

describe("the window onto the rows", () => {
  const rows = ["a", "b", "c", "d", "e"];

  test("an offset of zero shows the newest rows, which is what following means", () => {
    expect(slice(rows, 2, 0)).toEqual({ rows: ["d", "e"], total: 5, above: 3, below: 0 });
  });

  test("the offset counts rows from the bottom", () => {
    expect(slice(rows, 2, 2)).toEqual({ rows: ["b", "c"], total: 5, above: 1, below: 2 });
  });

  test("scrolling past the top stops at the top", () => {
    expect(slice(rows, 2, 99)).toEqual({ rows: ["a", "b"], total: 5, above: 0, below: 3 });
  });

  test("a transcript shorter than the window is shown whole", () => {
    const short = slice(["a"], 10, 0);

    expect(short.rows).toEqual(["a"]);
    expect(short.above).toBe(0);
    expect(short.below).toBe(0);
  });

  test("no height draws nothing rather than throwing", () => {
    expect(slice(rows, 0, 0).rows).toEqual([]);
  });
});
