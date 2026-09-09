import { describe, expect, test } from "bun:test";
import { hitTest, type FrameLayout } from "../src/hit";

/**
 * Click positions, as arithmetic. The frame is laid out from the bottom: the
 * status bar has the last row, the composer sits above it, the panel above that.
 */

const BASE: FrameLayout = {
  frameRows: 24,
  columns: 80,
  draft: "hello",
  cursor: 5,
  hint: false,
};

describe("the composer", () => {
  test("a click inside the line moves the caret there", () => {
    // Row 22 is the composer: 24 rows, the bar takes 23, one composer row.
    expect(hitTest(BASE, { row: 22, column: 4 })).toEqual({ target: "composer", cursor: 2 });
  });

  test("past the end of the text lands at the end", () => {
    expect(hitTest(BASE, { row: 22, column: 60 })).toEqual({ target: "composer", cursor: 5 });
  });

  test("a second line is found under the first", () => {
    const layout = { ...BASE, draft: "one\ntwo", cursor: 7 };

    expect(hitTest(layout, { row: 21, column: 3 })).toEqual({ target: "composer", cursor: 1 });
    expect(hitTest(layout, { row: 22, column: 3 })).toEqual({ target: "composer", cursor: 5 });
  });

  test("a hint under the composer moves it up a row", () => {
    expect(hitTest({ ...BASE, hint: true }, { row: 21, column: 4 })).toEqual({
      target: "composer",
      cursor: 2,
    });
  });

  test("the transcript above answers nothing", () => {
    expect(hitTest(BASE, { row: 3, column: 4 })).toBeUndefined();
  });
});

describe("the panel", () => {
  const layout: FrameLayout = {
    ...BASE,
    panel: { title: true, rows: 3, index: 0, modal: true },
  };

  test("rows are found under the border and the heading", () => {
    // Panel height: two borders, a heading, three rows and a footer — so it
    // starts at 22 - 7 = 15, and its first row is 15 + 1 + 1.
    expect(hitTest(layout, { row: 17, column: 5 })).toEqual({ target: "panel", index: 0 });
    expect(hitTest(layout, { row: 19, column: 5 })).toEqual({ target: "panel", index: 2 });
  });

  test("the border, the heading and the footer are not rows", () => {
    expect(hitTest(layout, { row: 15, column: 5 })).toBeUndefined();
    expect(hitTest(layout, { row: 16, column: 5 })).toBeUndefined();
    expect(hitTest(layout, { row: 20, column: 5 })).toBeUndefined();
  });

  test("a scrolled list answers with the row somebody sees, not the nth row", () => {
    const scrolled: FrameLayout = {
      ...BASE,
      panel: { title: false, rows: 40, index: 20, modal: true },
    };

    // The window is centred on 20, so it starts at row 14 and the panel — two
    // borders, two "more" markers, twelve rows and a footer — begins at 5. The
    // first clickable row is 7, and row 12 is five rows into the window.
    expect(hitTest(scrolled, { row: 12, column: 5 })).toEqual({ target: "panel", index: 19 });
  });
});
