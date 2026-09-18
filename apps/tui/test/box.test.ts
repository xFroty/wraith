import { describe, expect, test } from "bun:test";
import stringWidth from "string-width";
import { captionFill, rule } from "../src/box";
import { glyphsFor } from "../src/glyphs";

/**
 * The composer's frame, built as strings because Ink has no caption in a
 * border and the model belongs in the bottom edge.
 */

const unicode = glyphsFor("unicode");
const ascii = glyphsFor("ascii");

describe("a rule", () => {
  test("carries its corners and fills the rest", () => {
    expect(rule("top", 6, unicode)).toBe("╭────╮");
    expect(rule("bottom", 6, unicode)).toBe("╰────╯");
  });

  test("is exactly as wide as it was asked to be", () => {
    for (const width of [3, 10, 41, 80]) {
      expect(rule("top", width, unicode)).toHaveLength(width);
    }
  });

  test("a terminal without the glyphs gets the same widths in ASCII", () => {
    expect(rule("top", 6, ascii)).toBe("+----+");
  });
});

describe("the glyphs", () => {
  /**
   * The frame counts columns, so a fallback that changed a width would move the
   * border rather than just look different.
   */
  test("both sets are one column per glyph", () => {
    for (const set of [unicode, ascii]) {
      for (const glyph of Object.values(set)) expect(stringWidth(glyph)).toBe(1);
    }
  });
});

describe("a caption in the edge", () => {
  test("leaves two columns of rule before the corner", () => {
    const fill = captionFill("bottom", 40, 10, unicode);

    expect(fill).toBeDefined();
    expect(fill?.after).toBe("──╯");
    // The whole row still adds up: rule, caption, rule.
    expect((fill?.before.length ?? 0) + 10 + (fill?.after.length ?? 0)).toBe(40);
  });

  test("a caption with nowhere to go is refused rather than squeezed", () => {
    // Refusing is what lets the caller draw a plain rule instead of a border
    // with two dashes and a truncated model name in it.
    expect(captionFill("bottom", 20, 18, unicode)).toBeUndefined();
    expect(captionFill("bottom", 40, 0, unicode)).toBeUndefined();
  });
});
