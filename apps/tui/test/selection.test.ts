import { describe, expect, test } from "bun:test";
import { renderMarkdown, type TableBlock } from "@wraith-ai/ui-kit";
import {
  TEXT_COLUMN,
  cellAt,
  highlightRow,
  insideViewport,
  paintHighlight,
  rowAt,
  selectedText,
  selectionRange,
  spanFor,
  type Selection,
  type Span,
  type ViewportProbe,
} from "../src/selection";
import type { TranscriptLine } from "../src/state";
import { createWrapCache, type Row } from "../src/viewport";

/**
 * A selection is a range of places in the text, and every test below is about
 * the one thing that distinguishes it from a terminal's own: what lands in the
 * clipboard is the text, not the cells it was drawn in (§8.3.5).
 */

const ESC = String.fromCharCode(27);
const RED = `${ESC}[31m`;
const RESET = `${ESC}[0m`;
const OPEN = `${ESC}[7m`;
const CLOSE = `${ESC}[27m`;

function line(text: string, extra: Partial<TranscriptLine> = {}): TranscriptLine {
  return { text, role: "assistant", ...extra };
}

/** Wrapped the way the frame wraps them, so rows carry real provenance. */
function wrapped(lines: readonly TranscriptLine[], width: number): Row[] {
  return [...createWrapCache().rows(lines, width)];
}

function row(rows: readonly Row[], index: number): Row {
  const found = rows[index];
  if (found === undefined) throw new Error(`no row ${String(index)}`);
  return found;
}

/** A press on one cell dragged to another, as the mouse would build it. */
function drag(anchor: Span, focus: Span): Selection {
  return { anchor, focus, unit: "character", moved: true, dragging: false };
}

describe("the cell under the pointer", () => {
  const lines = [line("hello world")];
  const rows = wrapped(lines, 40);

  test("the text starts after the accent bar and the pad", () => {
    expect(cellAt(row(rows, 0), lines, TEXT_COLUMN)).toEqual({
      start: { line: 0, offset: 0 },
      end: { line: 0, offset: 1 },
    });
    expect(cellAt(row(rows, 0), lines, TEXT_COLUMN + 6).start.offset).toBe(6);
  });

  test("the chrome to the left is the start of the row, not a character", () => {
    const cell = cellAt(row(rows, 0), lines, 1);
    expect(cell.start).toEqual(cell.end);
    expect(cell.start.offset).toBe(0);
  });

  test("past the text is the end of the row", () => {
    const cell = cellAt(row(rows, 0), lines, 70);
    expect(cell.start.offset).toBe(11);
    expect(cell.end.offset).toBe(11);
  });

  test("a wide character takes both of its columns", () => {
    const wide = [line("日本語 text")];
    const drawn = wrapped(wide, 40);

    // 日 is columns 0–1 of the text, 本 columns 2–3.
    expect(cellAt(row(drawn, 0), wide, TEXT_COLUMN + 1).start.offset).toBe(0);
    expect(cellAt(row(drawn, 0), wide, TEXT_COLUMN + 2).start.offset).toBe(1);
  });

  test("a wrapped row points into the middle of its line", () => {
    const long = [line("one two three four")];
    const drawn = wrapped(long, 8);
    const second = row(drawn, 1);

    expect(cellAt(second, long, TEXT_COLUMN).start).toEqual({ line: 0, offset: second.start });
  });

  test("the prompt's marker cannot be pointed at", () => {
    const prompt = [line("❯ ask me", { role: "user", lead: 2 })];
    const drawn = wrapped(prompt, 40);

    expect(cellAt(row(drawn, 0), prompt, TEXT_COLUMN).start.offset).toBe(2);
  });
});

describe("double and triple clicks", () => {
  const lines = [line("open src/app/main.ts now", { lead: 0 })];
  const drawn = wrapped(lines, 60);
  const on = (column: number): Span => cellAt(row(drawn, 0), lines, TEXT_COLUMN + column);

  test("a word runs to white space, so a path comes whole", () => {
    const span = spanFor("word", lines, on(8));
    expect(selectedText(lines, { start: span.start, end: span.end })).toBe("src/app/main.ts");
  });

  test("a triple click takes the line", () => {
    const span = spanFor("line", lines, on(8));
    expect(selectedText(lines, { start: span.start, end: span.end })).toBe(
      "open src/app/main.ts now",
    );
  });

  test("a double-clicked word stays selected when the drag goes back past it", () => {
    const word = spanFor("word", lines, on(8));
    const selection: Selection = {
      anchor: word,
      focus: on(0),
      unit: "word",
      moved: true,
      dragging: false,
    };
    const range = selectionRange(selection);
    expect(range === undefined ? "" : selectedText(lines, range)).toBe("open src/app/main.ts");
  });
});

describe("what a selection covers", () => {
  const lines = [line("first line"), line("second line")];
  const drawn = wrapped(lines, 40);
  const at = (index: number, column: number): Span =>
    cellAt(row(drawn, index), lines, TEXT_COLUMN + column);

  test("a press that never moved is a click, not a selection", () => {
    const click: Selection = {
      anchor: at(0, 2),
      focus: at(0, 2),
      unit: "character",
      moved: false,
      dragging: false,
    };
    expect(selectionRange(click)).toBeUndefined();
  });

  test("forward, both ends include the character they sit on", () => {
    const range = selectionRange(drag(at(0, 0), at(0, 4)));
    expect(range === undefined ? "" : selectedText(lines, range)).toBe("first");
  });

  test("backward reads the same as forward", () => {
    const range = selectionRange(drag(at(0, 4), at(0, 0)));
    expect(range === undefined ? "" : selectedText(lines, range)).toBe("first");
  });

  test("across lines, a newline between them", () => {
    const range = selectionRange(drag(at(0, 6), at(1, 5)));
    expect(range === undefined ? "" : selectedText(lines, range)).toBe("line\nsecond");
  });
});

describe("what lands in the clipboard", () => {
  /**
   * The reason for the whole feature: a paragraph wrapped over three rows is
   * one line of text, and holding Shift copies it as three.
   */
  test("a wrapped paragraph comes back as one line", () => {
    const lines = [line(`${RED}one two three four${RESET}`)];
    const drawn = wrapped(lines, 8);
    const first = cellAt(row(drawn, 0), lines, TEXT_COLUMN);
    const last = cellAt(row(drawn, drawn.length - 1), lines, 80);

    const range = selectionRange(drag(first, last));
    expect(range === undefined ? "" : selectedText(lines, range)).toBe("one two three four");
  });

  test("the prompt's marker and the pad at the end of a line stay behind", () => {
    const lines = [line("❯ what is it   ", { role: "user", lead: 2 }), line("the answer")];
    const range = { start: { line: 0, offset: 0 }, end: { line: 1, offset: 10 } };

    expect(selectedText(lines, range)).toBe("what is it\nthe answer");
  });

  test("the colour stays behind too", () => {
    const lines = [line(`${RED}red${RESET} plain`)];
    expect(selectedText(lines, { start: { line: 0, offset: 0 }, end: { line: 0, offset: 9 } })).toBe(
      "red plain",
    );
  });
});

/**
 * A fitted table's screen rows are not slices of its lines — a wrapped cell
 * interleaves with its neighbours — so a row of a table goes as one piece, the
 * way it reads at full width (§8.1).
 */
describe("a row of a table", () => {
  const source = "| name | why |\n|---|---|\n| first | a cell much longer than the column |\n| second | short |";
  const block = renderMarkdown(source, { deferTables: true }).find(
    (entry): entry is TableBlock => typeof entry !== "string",
  );
  if (block === undefined) throw new Error("no table block");
  const lines = block.rows.map((text, at) => line(`  ${text}`, { lead: 2, table: { block, row: at } }));
  const drawn = wrapped(lines, 24);
  const first = drawn.findIndex((entry) => entry.line === 2);
  const wrappedRows = drawn.filter((entry) => entry.line === 2);

  test("is taken whole wherever the pointer lands, and copies at its natural width", () => {
    expect(wrappedRows.length).toBeGreaterThan(1);
    const cell = cellAt(row(drawn, first + 1), lines, TEXT_COLUMN + 12);
    expect(cell).toEqual({
      start: { line: 2, offset: 2 },
      end: { line: 2, offset: (lines[2]?.text.length ?? 0) },
    });

    const range = selectionRange(drag(cell, cell));
    expect(range === undefined ? "" : selectedText(lines, range)).toBe(
      (block.rows[2] ?? "").trimEnd(),
    );
  });

  test("a double click takes the row too, not a word of it", () => {
    const cell = cellAt(row(drawn, first), lines, TEXT_COLUMN + 3);
    expect(spanFor("word", lines, cell)).toEqual(cell);
  });

  test("is lit on every screen row it takes, past the lead", () => {
    const range = { start: { line: 2, offset: 2 }, end: { line: 3, offset: 2 } };
    for (const entry of wrappedRows) {
      expect(highlightRow(entry, range)).toEqual({
        from: 2,
        to: entry.text.length,
        through: entry.last,
      });
    }
  });
});

describe("what the frame paints", () => {
  const lines = [line("alpha beta"), line(""), line("gamma")];
  const drawn = wrapped(lines, 40);
  const range = { start: { line: 0, offset: 6 }, end: { line: 2, offset: 3 } };

  test("the covered part of each row, in the row's own offsets", () => {
    expect(highlightRow(row(drawn, 0), range)).toEqual({ from: 6, to: 10, through: true });
    expect(highlightRow(row(drawn, 2), range)).toEqual({ from: 0, to: 3, through: false });
  });

  /** An empty line in the middle of a selection must not look like a gap in it. */
  test("an empty line inside the range still shows as selected", () => {
    expect(highlightRow(row(drawn, 1), range)).toEqual({ from: 0, to: 0, through: true });
  });

  test("rows outside the range are left alone", () => {
    const narrow = { start: { line: 2, offset: 0 }, end: { line: 2, offset: 2 } };
    expect(highlightRow(row(drawn, 0), narrow)).toBeUndefined();
  });

  test("the chosen part is inverted and the colour around it survives", () => {
    const painted = paintHighlight(`${RED}alpha beta${RESET}`, { from: 6, to: 10, through: false }, OPEN, CLOSE);

    expect(painted).toContain(`${OPEN}beta${CLOSE}`);
    expect(painted.startsWith(RED)).toBe(true);
  });

  test("a selected newline is one inverted cell after the text", () => {
    expect(paintHighlight("", { from: 0, to: 0, through: true }, OPEN, CLOSE)).toBe(`${OPEN} ${CLOSE}`);
  });
});

describe("finding the row under the pointer", () => {
  const rows = wrapped([line("a"), line("b")], 40);
  // Two rows at the bottom of a six-row viewport that starts on screen row 1.
  const probe: ViewportProbe = { rows, top: 1, height: 6 };

  test("a short transcript sits at the bottom of its viewport", () => {
    expect(rowAt(probe, 5)?.text).toBe("a");
    expect(rowAt(probe, 6)?.text).toBe("b");
  });

  test("the empty space above it belongs to its first line", () => {
    expect(rowAt(probe, 2)?.text).toBe("a");
  });

  test("the viewport ends where the composer's chrome begins", () => {
    expect(insideViewport(probe, 1)).toBe(true);
    expect(insideViewport(probe, 6)).toBe(true);
    expect(insideViewport(probe, 0)).toBe(false);
    expect(insideViewport(probe, 7)).toBe(false);
  });
});
