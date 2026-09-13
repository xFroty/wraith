import { describe, expect, test } from "bun:test";
import { screenOf } from "../src/screen";

/**
 * The instrument itself, because an instrument nobody checks reports whatever
 * it likes — and here it would report "one status bar" for a screen showing
 * two, which is the one answer that must never be wrong.
 */

const ESC = String.fromCharCode(27);

describe("replaying what a terminal was told", () => {
  test("text lands where it was written, and nothing else is on screen", () => {
    const screen = screenOf("hello\nthere", { columns: 10, rows: 3 });
    expect(screen.rows).toEqual(["hello", "there", ""]);
  });

  test("colour is not content", () => {
    expect(screenOf(`${ESC}[31mred${ESC}[0m`, { columns: 10, rows: 1 }).text).toBe("red");
  });

  test("a line longer than the terminal wraps, as a row of its own", () => {
    expect(screenOf("abcdef", { columns: 3, rows: 3 }).rows).toEqual(["abc", "def", ""]);
  });

  test("writing past the last row scrolls the oldest one off", () => {
    expect(screenOf("a\nb\nc\nd", { columns: 4, rows: 3 }).rows).toEqual(["b", "c", "d"]);
  });

  /**
   * The sequence this whole file exists for: Ink erases the block it drew last
   * time and writes the new one over it. A replay that ignored the erase would
   * show both, which is precisely the bug the screen assertions look for.
   */
  test("an erased line is gone, not merely overwritten in place", () => {
    const written = [
      "old bar",
      `${ESC}[1A`, // up one
      `${ESC}[2K`, // erase that line
      `${ESC}[G`, // column one
      "new bar",
    ].join("");

    const screen = screenOf(written, { columns: 20, rows: 3 });
    expect(screen.rows[0]).toBe("new bar");
    expect(screen.text).not.toContain("old bar");
  });

  test("a shorter line does not leave the tail of a longer one behind", () => {
    // Without the erase, "shorter" over "a much longer line" leaves the rest.
    const written = `a much longer line${ESC}[G${ESC}[0Kshorter`;
    expect(screenOf(written, { columns: 40, rows: 2 }).rows[0]).toBe("shorter");
  });

  test("entering the alternate screen starts from nothing", () => {
    const written = `shell output\n${ESC}[?1049happ`;
    const screen = screenOf(written, { columns: 20, rows: 3 });
    expect(screen.text).not.toContain("shell output");
    expect(screen.rows[0]).toBe("app");
  });

  test("cursor addressing puts text where it says", () => {
    expect(screenOf(`${ESC}[2;3Hx`, { columns: 5, rows: 3 }).rows).toEqual(["", "  x", ""]);
  });
});
