import { describe, expect, test } from "bun:test";
import { diffStat, formatChange, formatDiff } from "../src/diff";
import { plainTheme, themeFor, type Theme } from "../src/theme";

/**
 * L1 — the unified diff (§8.1).
 *
 * The plain theme throughout, so a line is what a person would read.
 */

const lines = (count: number, prefix = "line"): string =>
  `${Array.from({ length: count }, (_, index) => `${prefix} ${String(index + 1)}`).join("\n")}\n`;

describe("formatChange", () => {
  test("counts, then the hunks, numbered where the fragment sits in the file", () => {
    const change = { path: "a.txt", startLine: 40, before: "one\ntwo", after: "one\nTWO\nthree" };
    expect(formatChange(change)).toEqual(["+2 −1", "40   one", "41 - two", "41 + TWO", "42 + three"]);
  });

  test("a long diff is capped with a count of what is left", () => {
    const change = { path: "n.txt", startLine: 1, before: "", after: lines(50) };
    const shown = formatChange(change, { maxLines: 10 });
    expect(shown).toHaveLength(12);
    expect(shown.at(-1)).toBe("… 40 more lines");
  });

  /**
   * The fragment of an HTML file starts inside `<style>`, which only the lines
   * above it say. Without them the grammar reads the CSS as plain markup text.
   */
  test("the lines above a fragment let its CSS come out as CSS", () => {
    const theme: Theme = {
      ...plainTheme,
      attr: (text) => `A(${text})`,
      addedBackground: "<A>",
      removedBackground: "<R>",
    };
    const bare = { path: "page.html", startLine: 3, before: "a { color: red; }", after: "a { color: blue; }" };

    expect(formatChange({ ...bare, lead: "<html>\n<style>" }, { theme }).join("\n")).toContain("A(color)");
    expect(formatChange(bare, { theme }).join("\n")).not.toContain("A(color)");
  });

  test("a change the log kept only part of says so", () => {
    const change = { path: "n.txt", startLine: 1, before: "", after: "a", cut: true };
    expect(formatChange(change).at(-1)).toBe("… the rest of the change is not kept");
  });
});

describe("formatDiff", () => {
  test("says so when nothing changed", () => {
    expect(formatDiff("same\n", "same\n")).toEqual(["(no change)"]);
  });

  test("names the file when it was given one", () => {
    expect(formatDiff("a\n", "b\n", { path: "src/a.ts" })[0]).toBe("--- src/a.ts");
  });

  test("marks what went and what came, each line under its number", () => {
    expect(formatDiff("one\ntwo\n", "one\nTWO\n")).toEqual(["1   one", "2 - two", "2 + TWO"]);
  });

  test("an addition at the end is an addition, not a rewrite", () => {
    expect(formatDiff("one\n", "one\ntwo\n")).toEqual(["1   one", "2 + two"]);
  });

  /**
   * A trailing newline terminates the last line rather than starting an empty
   * one. Getting this wrong reports a phantom change on every file that ends
   * the way every file ends.
   */
  test("a trailing newline is not a line", () => {
    expect(formatDiff("one\ntwo", "one\ntwo\n")).toEqual(["(no change)"]);
    expect(diffStat("one\n", "one")).toEqual({ added: 0, removed: 0 });
  });

  test("keeps the context it was asked for and no more", () => {
    const before = lines(20);
    const after = before.replace("line 10", "CHANGED");
    const shown = formatDiff(before, after, { context: 2 });

    expect(shown).toContain("10 - line 10");
    expect(shown).toContain("10 + CHANGED");
    expect(shown[0]).toBe(" 8   line 8");
    expect(shown).not.toContain(" 7   line 7");
  });

  /** A skipped run is marked, so two hunks never read as one block of adjacent lines. */
  const skips = (shown: readonly string[]): number =>
    shown.filter((line) => line.trim() === "…").length;

  test("distant changes get their own hunks", () => {
    const before = lines(40);
    const after = before.replace("line 5", "FIRST").replace("line 35", "SECOND");
    expect(skips(formatDiff(before, after, { context: 2 }))).toBe(1);
  });

  /**
   * Two changes close together share a hunk. Splitting them would print the
   * same unchanged lines twice — once as one hunk's tail and once as the next
   * one's head.
   */
  test("nearby changes share one hunk", () => {
    const before = lines(20);
    const after = before.replace("line 10", "A").replace("line 12", "B");
    expect(skips(formatDiff(before, after, { context: 3 }))).toBe(0);
  });

  /**
   * The quadratic step is affordable only because identical head and tail are
   * removed first. When they are not enough, saying so beats spending a second
   * on a diff nobody reads line by line.
   */
  test("summarises a change too large to read", () => {
    const shown = formatDiff(lines(4000, "old"), lines(4000, "new"));
    expect(shown[0]).toContain("4000 lines replaced by 4000");
    expect(shown).toHaveLength(2);
  });

  test("a large file with a small edit is still shown line by line", () => {
    const before = lines(4000);
    const after = before.replace("line 2000", "CHANGED");
    const shown = formatDiff(before, after);
    expect(shown).toContain("2000 + CHANGED");
  });

  /**
   * Where the terminal can tint, the change is marked by a background and the
   * code keeps its highlighting; a coloured line would drown it (§8.1).
   */
  test("with backgrounds the code is highlighted and the change is tinted", () => {
    const theme: Theme = {
      ...plainTheme,
      keyword: (text) => `K(${text})`,
      addedBackground: "<A>",
      removedBackground: "<R>",
    };
    const shown = formatDiff("const a = 1;\n", "const a = 2;\n", { theme, language: "ts" });

    expect(shown[0]?.startsWith("<R>")).toBe(true);
    expect(shown[1]?.startsWith("<A>")).toBe(true);
    expect(shown[1]).toContain("K(const)");
  });

  test("in sixteen colours the lines are coloured instead, and the code is left alone", () => {
    const theme: Theme = { ...plainTheme, keyword: (text) => `K(${text})` };
    const shown = formatDiff("const a = 1;\n", "const a = 2;\n", { theme, language: "ts" });
    expect(shown.join("\n")).not.toContain("K(");
  });

  test("a tab is drawn as spaces, so the gutter cannot push it to another stop", () => {
    expect(formatDiff("\tx\n", "\ty\n")).toEqual(["1 -     x", "1 +     y"]);
  });
});

describe("themeFor", () => {
  test("tints a diff only where the terminal has the colours for it", () => {
    expect(themeFor({ colour: true, depth: "truecolor" }).addedBackground).toBeDefined();
    expect(themeFor({ colour: true, depth: "256" }).removedBackground).toBeDefined();
    expect(themeFor({ colour: true, depth: "basic" }).addedBackground).toBeUndefined();
    expect(themeFor({ colour: false, depth: "truecolor" })).toBe(plainTheme);
  });
});

describe("diffStat", () => {
  test("counts both sides of a change", () => {
    expect(diffStat("a\nb\nc\n", "a\nB\nc\nd\n")).toEqual({ added: 2, removed: 1 });
  });
});
