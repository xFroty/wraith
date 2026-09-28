import { describe, expect, test } from "bun:test";
import stringWidth from "string-width";
import { renderMarkdown, type TableBlock } from "@wraith-ai/ui-kit";
import type { TranscriptLine, TranscriptRole } from "../src/state";
import {
  CHROME_COLUMNS,
  createWrapCache,
  fitWidth,
  padTo,
  proseWidth,
  slice,
  thumb,
  wrapLine,
  wrapRows,
} from "../src/viewport";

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

function line(text: string, role: TranscriptRole = "assistant"): TranscriptLine {
  return { text, role };
}

function lines(texts: readonly string[], role: TranscriptRole = "assistant"): TranscriptLine[] {
  return texts.map((text) => line(text, role));
}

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

  test("the role rides along on every row a line takes, and so does where it came from", () => {
    expect(wrapRows("one two three", "tool", 7, undefined, 4)).toEqual([
      { text: "one two", role: "tool", line: 4, start: 0, last: false },
      // `trim: false`, so the space the break fell on stays where it was.
      { text: " three", role: "tool", line: 4, start: 7, last: true },
    ]);
  });

  /**
   * What a selection stands on (§8.3.5): the rows of a line, joined, are the
   * line. A wrap that dropped the space it broke on would shift every offset
   * after it by one, and a copied paragraph would lose a character per row.
   */
  test("the rows of a line put back together are the line, escapes and all aside", () => {
    const cases = [
      "foo bar baz qux",
      "a  b   c    dddddddddddd e",
      "zażółć gęślą jaźń i tak dalej",
      `${RED}bold text${CLOSE} and more words here`,
    ];

    for (const text of cases) {
      const rows = wrapRows(text, "assistant", 7);
      const plain = (value: string): string => value.replace(new RegExp(`${ESC}\\[[0-9;]*m`, "g"), "");
      expect(rows.map((row) => plain(row.text)).join("")).toBe(plain(text));
      // Each row starts where the previous one's text ended.
      for (const [index, row] of rows.entries()) {
        const before = rows.slice(0, index).map((earlier) => plain(earlier.text)).join("");
        expect(row.start).toBe(before.length);
      }
    }
  });
});

describe("the reading width", () => {
  test("prose fills the terminal, and a narrow one has a floor", () => {
    expect(proseWidth(200)).toBe(200 - CHROME_COLUMNS);
    expect(proseWidth(10)).toBe(20);
  });

  test("a terminal that does not say falls back rather than wrapping to zero", () => {
    expect(proseWidth(0)).toBe(80);
    expect(proseWidth(Number.NaN)).toBe(80);
  });

  /**
   * The regression for a width nobody applied: until step 9 the frame wrapped
   * at the raw terminal width, so both the cap and the chrome were missing from
   * the only place they matter.
   */
  test("prose leaves room for the chrome around it", () => {
    expect(proseWidth(90)).toBe(90 - CHROME_COLUMNS);
  });
});

describe("cutting and padding a painted line", () => {
  test("a line that fits is left exactly as it was", () => {
    expect(fitWidth(`${RED}hello${CLOSE}`, 10)).toBe(`${RED}hello${CLOSE}`);
  });

  test("a cut keeps the escapes and marks what was lost", () => {
    const cut = fitWidth(`${RED}hello world${CLOSE}`, 6);

    expect(cut).toContain(RED);
    expect(cut.endsWith("…")).toBe(true);
  });

  test("padding measures the text, not the escapes", () => {
    expect(padTo(`${RED}ab${CLOSE}`, 5)).toBe(`${RED}ab${CLOSE}   `);
    expect(padTo("abcdef", 3)).toBe("abcdef");
  });
});

describe("the scrollbar's thumb", () => {
  test("everything visible fills the track", () => {
    expect(thumb(5, 10, 0)).toEqual({ start: 0, size: 10 });
  });

  test("at the bottom it rests against the bottom", () => {
    const { start, size } = thumb(100, 10, 90);
    expect(start + size).toBe(10);
  });

  test("at the top it starts at the top", () => {
    expect(thumb(100, 10, 0).start).toBe(0);
  });

  test("it never disappears, however long the conversation", () => {
    expect(thumb(100_000, 10, 500).size).toBe(1);
  });
});

describe("the wrap cache", () => {
  const rows = lines(["one two three four", "five six", ""]);

  test("appending wraps only what arrived, and agrees with wrapping the lot", () => {
    const cache = createWrapCache();

    cache.rows(rows.slice(0, 1), 8);
    const incremental = cache.rows(rows, 8);
    const fromScratch = createWrapCache().rows(rows, 8);

    expect(incremental).toEqual(fromScratch);
  });

  test("a width change throws the wrap away instead of reusing it", () => {
    const cache = createWrapCache();

    const narrow = [...cache.rows(rows, 8)];
    const wide = cache.rows(rows, 40);

    expect(wide).not.toEqual(narrow);
    expect(wide).toEqual(createWrapCache().rows(rows, 40));
  });

  /**
   * The transcript only grows (§M7, session 1, note 9), so this is a guard
   * against a future that forgets: a cache trusting an index it never checks is
   * how a frame ends up drawing the previous conversation.
   */
  test("a shorter list is rebuilt rather than sliced from the old one", () => {
    const cache = createWrapCache();

    cache.rows(lines(["aaa", "bbb", "ccc"]), 10);

    expect(cache.rows([line("zzz")], 10)).toEqual([
      { ...line("zzz"), line: 0, start: 0, last: true },
    ]);
  });

  test("every row knows which line it came from, counted across the transcript", () => {
    const cache = createWrapCache();

    // "one two three four" takes three rows at eight columns, "five six" one.
    expect(cache.rows(rows, 8).map((row) => [row.line, row.start, row.last])).toEqual([
      [0, 0, false],
      [0, 8, false],
      [0, 14, true],
      [1, 0, true],
      [2, 0, true],
    ]);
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
    cache.rows(rows, 8);

    expect(cache.rowOf(0)).toBe(0);
    expect(cache.rowOf(1)).toBe(3);
    expect(cache.rowOf(2)).toBe(4);
  });

  test("a line past the end is the end, not a crash", () => {
    const cache = createWrapCache();
    const wrapped = cache.rows(rows, 8);

    expect(cache.rowOf(-1)).toBe(0);
    expect(cache.rowOf(99)).toBe(wrapped.length);
  });

  test("the same line moves when the width changes", () => {
    const cache = createWrapCache();

    cache.rows(rows, 8);
    const narrow = cache.rowOf(1);
    cache.rows(rows, 40);

    expect(cache.rowOf(1)).toBeLessThan(narrow);
  });
});

describe("a table in the transcript (§8.1)", () => {
  const source = [
    "| name | why |",
    "|---|---|",
    "| first | a cell that is much longer than the width can hold |",
    "| second | short |",
  ].join("\n");
  const block = renderMarkdown(source, { deferTables: true }).find(
    (entry): entry is TableBlock => typeof entry !== "string",
  );
  if (block === undefined) throw new Error("no table block");
  const table: TranscriptLine[] = block.rows.map((text, row) => ({
    text: `  ${text}`,
    role: "assistant",
    lead: 2,
    table: { block, row },
  }));

  /**
   * §M7.6, point 24. Wrapped like prose, the rule broke into rows of `─` and
   * the long cell ran back to column 0; fitted, it stays a table.
   */
  test("is fitted to the width rather than wrapped, and fitted again when that changes", () => {
    const cache = createWrapCache();
    const narrow = [...cache.rows(table, 40)];
    for (const row of narrow) expect(stringWidth(row.text)).toBeLessThanOrEqual(40);
    // Every line of a fitted table carries its separators, the wrapped cell's too.
    for (const row of narrow) expect(/[│┼]/.test(row.text)).toBe(true);

    const wide = cache.rows(table, 80);
    expect(wide.length).toBeLessThan(narrow.length);
    for (const row of wide) expect(stringWidth(row.text)).toBeLessThanOrEqual(80);
  });

  test("every row keeps the lead and is marked as no slice of its line", () => {
    const rows = createWrapCache().rows(table, 40);
    for (const row of rows) {
      expect(row.text.startsWith("  ")).toBe(true);
      expect(row.whole).toBe(true);
    }
    // Header, rule and two rows of data: each screen row belongs to one of them.
    expect([...new Set(rows.map((row) => row.line))]).toEqual([0, 1, 2, 3]);
  });
});

describe("the window onto the rows", () => {
  const rows = lines(["a", "b", "c", "d", "e"]);

  test("an offset of zero shows the newest rows, which is what following means", () => {
    expect(slice(rows, 2, 0)).toEqual({
      rows: lines(["d", "e"]),
      total: 5,
      above: 3,
      below: 0,
    });
  });

  test("the offset counts rows from the bottom", () => {
    expect(slice(rows, 2, 2)).toEqual({
      rows: lines(["b", "c"]),
      total: 5,
      above: 1,
      below: 2,
    });
  });

  test("scrolling past the top stops at the top", () => {
    expect(slice(rows, 2, 99)).toEqual({
      rows: lines(["a", "b"]),
      total: 5,
      above: 0,
      below: 3,
    });
  });

  test("a transcript shorter than the window is shown whole", () => {
    const short = slice([line("a")], 10, 0);

    expect(short.rows).toEqual([line("a")]);
    expect(short.above).toBe(0);
    expect(short.below).toBe(0);
  });

  test("no height draws nothing rather than throwing", () => {
    expect(slice(rows, 0, 0).rows).toEqual([]);
  });
});
