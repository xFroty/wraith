import { describe, expect, test } from "bun:test";
import { highlight, languageForPath, noHighlight } from "../src/highlight";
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
  title: (text) => `T(${text})`,
  tag: (text) => `G(${text})`,
  attr: (text) => `A(${text})`,
};

const one = (code: string, lang?: string): string => highlight(code, lang, labelled)[0] ?? "";

describe("highlight", () => {
  test("separates keywords, strings and numbers from the rest", () => {
    expect(one('const x = "hi";', "ts")).toBe('K(const) x = S("hi");');
    expect(one("let n = 42;", "ts")).toBe("K(let) n = N(42);");
  });

  test("dims a comment to the end of the line", () => {
    expect(one("code(); // and a note", "ts")).toBe("T(code)(); C(// and a note)");
    expect(one("value = 1  # a note", "py")).toBe("value = N(1)  C(# a note)");
  });

  test("knows a language by its usual other names", () => {
    expect(one("def f():", "python")).toBe("K(def) T(f)():");
    expect(one("func main() {", "golang")).toBe("K(func) T(main)() {");
    expect(one("if x; then", "bash")).toBe("K(if) x; K(then)");
  });

  /** The two the old lexer could not do, and the reason it was replaced (§8.1). */
  test("knows markup and styles", () => {
    const html = one('<button class="a">Go</button>', "html");
    expect(html).toContain("G(button)");
    expect(html).toContain("A(class)");
    expect(html).toContain('S("a")');

    const css = one("button { border: 0; }", "css");
    expect(css).toContain("G(button)");
    expect(css).toContain("A(border)");
    expect(css).toContain("N(0)");
  });

  test("finds the language from a file's name", () => {
    expect(languageForPath("src/app.tsx")).toBe("tsx");
    expect(languageForPath("C:\\repo\\index.html")).toBe("html");
    expect(languageForPath("scripts/build.ps1")).toBe("ps1");
    expect(languageForPath("infra/Dockerfile")).toBe("dockerfile");
    expect(languageForPath("notes.unheard-of")).toBeUndefined();
  });

  /** Guessing misreads short fragments, and a wrong colour is a wrong claim about the code. */
  test("an unknown language, or none, is left as plain text", () => {
    expect(highlight('thing "text" 7', "brainfuck", labelled)).toEqual(['thing "text" 7']);
    expect(highlight('thing "text" 7', undefined, labelled)).toEqual(['thing "text" 7']);
  });

  /**
   * The grammar knows a template literal runs on, and each line carries its own
   * colour — the transcript wraps and selects lines one at a time.
   */
  test("a string that spans lines keeps its colour on each of them", () => {
    expect(highlight("x = `open\nnext = 1`", "ts", labelled)).toEqual(["x = S(`open)", "S(next = 1`)"]);
  });

  test("gives back the text as written, entities and all", () => {
    const code = 'if (a < b && c > "d") {}';
    expect(highlight(code, "ts", plainTheme)).toEqual([code]);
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
    expect(highlight("foo(bar, baz);", "ts", counting)[0]).toBe("foo[(bar, baz);]");
  });

  test("the off switch keeps the lines and drops the colour", () => {
    expect(noHighlight('const x = "hi";', "ts", labelled)).toEqual(['const x = "hi";']);
  });
});
