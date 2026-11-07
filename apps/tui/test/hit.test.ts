import { describe, expect, test } from "bun:test";
import { composerOffset, hitTest, type FrameLayout } from "../src/hit";

/**
 * Click positions, as arithmetic. The frame is laid out from the bottom: the
 * footer has the last row, the composer's frame sits above it — a rule, the
 * text, a rule — and the panel above that.
 *
 * These numbers moved with step 9, and for a while the arithmetic did not: a
 * click on the composer's text landed on its bottom rule and did nothing. The
 * regression that caught it drives a real frame (`fullscreen.test.tsx`), since
 * a test of this file alone agrees with whatever layout it was written against.
 */

const BASE: FrameLayout = {
  frameRows: 24,
  columns: 80,
  draft: "hello",
  cursor: 5,
  hint: false,
  activity: false,
};

describe("the composer", () => {
  test("a click inside the line moves the caret there", () => {
    // 24 rows: the footer takes 23, the bottom rule 22, so the text is on 21.
    // The text starts four columns in — border, padding, `❯ `.
    expect(hitTest(BASE, { row: 21, column: 6 })).toEqual({ target: "composer", cursor: 2 });
  });

  test("past the end of the text lands at the end", () => {
    expect(hitTest(BASE, { row: 21, column: 60 })).toEqual({ target: "composer", cursor: 5 });
  });

  test("the rules around the text are not the text", () => {
    expect(hitTest(BASE, { row: 22, column: 6 })).toBeUndefined();
    expect(hitTest(BASE, { row: 20, column: 6 })).toBeUndefined();
  });

  test("a second line is found under the first", () => {
    const layout = { ...BASE, draft: "one\ntwo", cursor: 7 };

    expect(hitTest(layout, { row: 20, column: 5 })).toEqual({ target: "composer", cursor: 1 });
    expect(hitTest(layout, { row: 21, column: 5 })).toEqual({ target: "composer", cursor: 5 });
  });

  test("a hint sits above the frame, so the text stays where it was", () => {
    expect(hitTest({ ...BASE, hint: true }, { row: 21, column: 6 })).toEqual({
      target: "composer",
      cursor: 2,
    });
  });

  test("the transcript above answers nothing", () => {
    expect(hitTest(BASE, { row: 3, column: 4 })).toBeUndefined();
  });
});

describe("a drag that started in the composer", () => {
  test("follows the pointer inside the text", () => {
    expect(composerOffset(BASE, { row: 21, column: 7 })).toBe(3);
  });

  /** Dragged off the text, it runs to the draft's end rather than stopping short. */
  test("above the text is its start, below it its end", () => {
    expect(composerOffset(BASE, { row: 5, column: 40 })).toBe(0);
    expect(composerOffset(BASE, { row: 23, column: 0 })).toBe(5);
  });
});

describe("the panel", () => {
  const layout: FrameLayout = {
    ...BASE,
    panel: { title: true, rows: 3, index: 0, modal: true },
  };

  test("rows are found under the border and the heading", () => {
    // The footer stands aside for the panel, so the text is on 22 and the top
    // rule on 21. The panel — two borders, a heading, three rows and a footer —
    // ends above that rule: it starts at 21 - 7 = 14, its first row is 16.
    expect(hitTest(layout, { row: 16, column: 5 })).toEqual({ target: "panel", index: 0 });
    expect(hitTest(layout, { row: 18, column: 5 })).toEqual({ target: "panel", index: 2 });
  });

  test("the border, the heading and the footer are not rows", () => {
    expect(hitTest(layout, { row: 14, column: 5 })).toBeUndefined();
    expect(hitTest(layout, { row: 15, column: 5 })).toBeUndefined();
    expect(hitTest(layout, { row: 19, column: 5 })).toBeUndefined();
  });

  test("a hint pushes the panel up by its row", () => {
    expect(hitTest({ ...layout, hint: true }, { row: 15, column: 5 })).toEqual({
      target: "panel",
      index: 0,
    });
  });

  test("a running turn's activity line pushes the panel up by its rows, the hint by another", () => {
    // The line and a blank row on either side of it: three rows.
    expect(hitTest({ ...layout, activity: true }, { row: 13, column: 5 })).toEqual({
      target: "panel",
      index: 0,
    });
    expect(hitTest({ ...layout, activity: true, hint: true }, { row: 12, column: 5 })).toEqual({
      target: "panel",
      index: 0,
    });
  });

  test("a scrolled list answers with the row somebody sees, not the nth row", () => {
    const scrolled: FrameLayout = {
      ...BASE,
      panel: { title: false, rows: 40, index: 20, modal: true },
    };

    // The window is centred on 20, so it starts at row 14 and the panel — two
    // borders, two "more" markers, twelve rows and a footer — begins at 21 - 17
    // = 4. The first clickable row is 6, and row 11 is five rows into the window.
    expect(hitTest(scrolled, { row: 11, column: 5 })).toEqual({ target: "panel", index: 19 });
  });
});
