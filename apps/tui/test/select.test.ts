import { describe, expect, test } from "bun:test";
import { moveSelection, selectWindow, selectedRow, type SelectRow } from "../src/select";

/** The list every widget here is made of; these tests were the card's. */

const rows: readonly SelectRow<string>[] = [
  { value: "one", label: "one" },
  { value: "two", label: "two" },
  { value: "three", label: "three", disabled: "why not" },
  { value: "four", label: "four" },
];

describe("moving between rows", () => {
  test("wraps in both directions", () => {
    expect(moveSelection(rows, 0, -1)).toBe(3);
    expect(moveSelection(rows, 3, 1)).toBe(0);
  });

  test("steps over a disabled row rather than resting on it", () => {
    expect(moveSelection(rows, 1, 1)).toBe(3);
    expect(moveSelection(rows, 3, -1)).toBe(1);
  });

  test("stays put when every other row is unavailable", () => {
    const only: readonly SelectRow<string>[] = [
      { value: "one", label: "one" },
      { value: "two", label: "two", disabled: "why" },
    ];

    expect(moveSelection(only, 0, 1)).toBe(0);
  });

  test("answers zero for a list with nothing in it", () => {
    expect(moveSelection([], 0, 1)).toBe(0);
  });
});

describe("choosing a row", () => {
  test("answers nothing for a disabled row", () => {
    expect(selectedRow(rows, 2)).toBeUndefined();
  });

  test("answers nothing for a number nobody drew", () => {
    expect(selectedRow(rows, 8)).toBeUndefined();
  });

  test("answers the row for anything else", () => {
    expect(selectedRow(rows, 1)?.value).toBe("two");
  });
});

describe("the window over a long list", () => {
  test("draws everything when it all fits", () => {
    expect(selectWindow(4, 0, 10)).toEqual({ start: 0, count: 4, above: 0, below: 0 });
  });

  test("keeps the cursor on screen at either end", () => {
    const top = selectWindow(40, 0, 5);
    expect(top.start).toBe(0);
    expect(top.below).toBe(35);

    const bottom = selectWindow(40, 39, 5);
    expect(bottom.start).toBe(35);
    expect(bottom.below).toBe(0);
    expect(bottom.above).toBe(35);
  });

  test("carries the cursor through the middle of the window", () => {
    const window = selectWindow(40, 20, 5);

    expect(window.start).toBeLessThanOrEqual(20);
    expect(window.start + window.count).toBeGreaterThan(20);
    expect(window.above + window.count + window.below).toBe(40);
  });

  test("survives an index nobody could have reached", () => {
    expect(selectWindow(3, 99, 5).start).toBe(0);
    expect(selectWindow(0, 0, 5).count).toBe(1);
  });
});
