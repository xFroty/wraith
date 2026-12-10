import { describe, expect, test } from "bun:test";
import stringWidth from "string-width";
import { captionFill, rule } from "../src/box";
import { GLYPHS as unicode } from "../src/glyphs";

/**
 * The composer's frame, built as strings because Ink has no caption in a
 * border and the model belongs in the bottom edge.
 */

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
});

describe("the glyphs", () => {
  /** The frame counts columns, so a wider glyph would move the border. */
  test("each is one column wide", () => {
    for (const glyph of Object.values(unicode)) expect(stringWidth(glyph)).toBe(1);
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
