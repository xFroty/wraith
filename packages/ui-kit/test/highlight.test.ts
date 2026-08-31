import { describe, expect, test } from "bun:test";
import { highlight, noHighlight } from "../src/highlight";
import { plainTheme, type Theme } from "../src/theme";

/**
 * L1 — code colouring (§8.1).
 *
 * Asserted through a theme that labels instead of colouring, so a test says
 * which category a piece of code landed in rather than which escape sequence it
 * was wrapped in. What matters is the classification; the palette is the
 * theme's business.
 */
const labelled: Theme = {
  ...plainTheme,
  keyword: (text) => `K(${text})`,
  string: (text) => `S(${text})`,
  number: (text) => `N(${text})`,
  dim: (text) => `C(${text})`,
};

const one = (code: string, lang?: string): string => highlight(code, lang, labelled)[0] ?? "";

describe("highlight", () => {
  test("separates keywords, strings and numbers from the rest", () => {
    expect(one('const x = "hi";', "ts")).toBe('K(const) x = S("hi");');
    expect(one("let n = 42;", "ts")).toBe("K(let) n = N(42);");
  });

  test("dims a comment to the end of the line", () => {
    expect(one("code(); // and a note", "ts")).toBe("code(); C(// and a note)");
    expect(one("value = 1  # a note", "py")).toBe("value = N(1)  C(# a note)");
  });

  test("knows a language by its usual other names", () => {
    expect(one("def f():", "python")).toBe("K(def) f():");
    expect(one("func main() {", "golang")).toBe("K(func) main() {");
    expect(one("if x; then", "bash")).toBe("K(if) x; K(then)");
  });

  test("falls back to strings and numbers for a language it does not know", () => {
    expect(one('thing "text" 7', "brainfuck")).toBe('thing S("text") N(7)');
    expect(one('thing "text"')).toBe('thing S("text")');
  });

  test("a word that merely contains a keyword is not one", () => {
    expect(one("constant = 1;", "ts")).toBe("constant = N(1);");
  });

  test("an escaped quote does not end a string", () => {
    expect(one('"a\\"b" tail', "ts")).toBe('S("a\\"b") tail');
  });

  /**
   * An unterminated string is a line of code that is still being typed, or a
   * template literal split across lines. Colouring to the end of the line keeps
   * the text intact; scanning past it would swallow the next line's code.
   */
  test("an unterminated string stops at the end of the line", () => {
    expect(highlight('x = "open\nnext = 1', undefined, labelled)).toEqual([
      'x = S("open)',
      "next = N(1)",
    ]);
  });

  test("keeps one line per line", () => {
    expect(highlight("a\nb\nc", "ts", plainTheme)).toEqual(["a", "b", "c"]);
  });

  /**
   * Not cosmetic: painting every bracket and space separately turns one line of
   * code into a line that is mostly escape sequences, and in a full-screen
   * frame that is the per-frame cost.
   */
  test("runs of ordinary code are painted once, not per character", () => {
    const counting: Theme = { ...plainTheme, text: (text) => `[${text}]` };
    expect(highlight("foo(bar, baz);", "ts", counting)[0]).toBe("[foo(bar, baz);]");
  });

  test("the off switch keeps the lines and drops the colour", () => {
    expect(noHighlight('const x = "hi";', "ts", labelled)).toEqual(['const x = "hi";']);
  });
});
