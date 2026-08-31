import { describe, expect, test } from "bun:test";
import { markdownStream, renderMarkdown } from "../src/markdown";
import { ansiTheme, plainTheme } from "../src/theme";

/**
 * L1 — markdown to lines (§8.1).
 *
 * Assertions are on the plain theme wherever the shape is what matters, so a
 * line's `length` is what a person would see. The colour tests say so.
 */

const DOCUMENT = [
  "# Build script",
  "",
  "The flag goes through `util.parseArgs`, so it is **one entry** in `options`",
  "plus a *branch* before the download.",
  "",
  "- first item",
  "- second item",
  "  - nested one",
  "",
  "1. ordered",
  "2. also ordered",
  "",
  "> A quote.",
  "",
  "```ts",
  "const targets = TARGETS.filter((t) => t.windows === true);",
  "```",
  "",
  "| flag | meaning |",
  "| --- | --- |",
  "| --dry-run | skip the download |",
  "",
  "---",
].join("\n");

describe("renderMarkdown", () => {
  test("keeps the heading marker and the words", () => {
    expect(renderMarkdown("## A heading")).toEqual(["## A heading"]);
  });

  test("unwraps inline markup rather than printing its syntax", () => {
    const [line] = renderMarkdown("some **bold** and *slanted* and `code` words");
    expect(line).toBe("some bold and slanted and code words");
  });

  test("shows a link's target only when it says something the text does not", () => {
    expect(renderMarkdown("[the docs](https://bun.sh)")).toEqual(["the docs (https://bun.sh)"]);
    expect(renderMarkdown("<https://bun.sh>")).toEqual(["https://bun.sh"]);
  });

  test("marks list items and keeps a tight list tight", () => {
    expect(renderMarkdown("- one\n  - nested\n- two")).toEqual(["• one", "  • nested", "• two"]);
  });

  test("numbers an ordered list from its own start", () => {
    expect(renderMarkdown("3. three\n4. four")).toEqual(["3. three", "4. four"]);
  });

  test("renders task boxes", () => {
    expect(renderMarkdown("- [x] done\n- [ ] not")).toEqual(["• [x] done", "• [ ] not"]);
  });

  test("bars a quote", () => {
    expect(renderMarkdown("> quoted")).toEqual(["│ quoted"]);
  });

  test("lays a table out in columns without padding the last one", () => {
    const lines = renderMarkdown("| a | bb |\n| --- | --- |\n| cccc | d |");
    expect(lines[0]).toBe("a    │ bb");
    expect(lines[2]).toBe("cccc │ d");
  });

  /**
   * A wrapped line of code is a line of code that lies about what it says, so
   * the width has no authority inside a fence.
   */
  test("never wraps code, however narrow the terminal", () => {
    const code = "const x = 1; // a comment that is much longer than the width";
    const lines = renderMarkdown(["```ts", code, "```"].join("\n"), { width: 20 });
    expect(lines).toEqual([code]);
  });

  test("wraps prose to the width it was given", () => {
    const lines = renderMarkdown("word ".repeat(40).trim(), { width: 30 });
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(30);
  });

  /**
   * The reason spans are painted piece by piece instead of the finished string
   * being wrapped: a measurement that counts escape bytes wraps a coloured line
   * far too early, and the fault is invisible on the plain theme.
   */
  test("measures the words, not the escape codes", () => {
    const source = "**bold words** ".repeat(10).trim();
    const plain = renderMarkdown(source, { width: 40, theme: plainTheme });
    const coloured = renderMarkdown(source, { width: 40, theme: ansiTheme });
    expect(coloured).toHaveLength(plain.length);
  });

  test("keeps a hard break as a break", () => {
    expect(renderMarkdown("one  \ntwo")).toEqual(["one", "two"]);
  });

  test("shows html instead of interpreting or dropping it", () => {
    expect(renderMarkdown("<details>hidden</details>")).toEqual(["<details>hidden</details>"]);
  });

  test("separates blocks with one blank line and none at the end", () => {
    expect(renderMarkdown("one\n\ntwo")).toEqual(["one", "", "two"]);
  });
});

describe("markdownStream", () => {
  /**
   * The invariant the whole split rests on: a document fed one character at a
   * time has to arrive at exactly the lines it renders whole. Anything that
   * commits a block too early — a setext heading, a growing list, an unclosed
   * fence — breaks this and nothing else notices.
   */
  test("a document streamed character by character renders as the whole one", () => {
    let rest = "";
    const emitted: string[] = [];

    for (const character of DOCUMENT) {
      const step = markdownStream(rest + character, { width: 72 });
      emitted.push(...step.committed);
      rest = step.rest;
    }

    const final = markdownStream(rest, { width: 72 });
    emitted.push(...final.committed, ...final.pending);

    while (emitted[emitted.length - 1] === "") emitted.pop();
    expect(emitted).toEqual(renderMarkdown(DOCUMENT, { width: 72 }));
  });

  test("holds the last block back and hands its source back with it", () => {
    const step = markdownStream("done\n\nstill wri");
    expect(step.committed).toEqual(["done", ""]);
    expect(step.pending).toEqual(["still wri"]);
    expect(step.rest).toBe("still wri");
  });

  test("commits nothing at all while the first block is still arriving", () => {
    const step = markdownStream("# Ti");
    expect(step.committed).toEqual([]);
    expect(step.rest).toBe("# Ti");
  });

  /**
   * An unclosed fence is the case that makes a naive renderer flash raw
   * markers: it stays pending, so the fence is never committed half-open.
   */
  test("keeps an unclosed code fence pending", () => {
    const step = markdownStream("```ts\nconst x = 1;");
    expect(step.committed).toEqual([]);
    expect(step.rest).toBe("```ts\nconst x = 1;");
  });

  test("a growing list stays one pending block", () => {
    const step = markdownStream("- one\n- two\n- thr");
    expect(step.committed).toEqual([]);
    expect(step.pending).toEqual(["• one", "• two", "• thr"]);
  });

  test("the pending block carries no trailing blank line", () => {
    expect(markdownStream("a paragraph").pending).toEqual(["a paragraph"]);
  });

  test("empty in, empty out", () => {
    expect(markdownStream("")).toEqual({ committed: [], pending: [], rest: "" });
  });
});
