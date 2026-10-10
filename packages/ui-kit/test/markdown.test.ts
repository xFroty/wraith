import { describe, expect, test } from "bun:test";
import stringWidth from "string-width";
import {
  createProseStream,
  markdownStream,
  renderMarkdown,
  type MarkdownLine,
  type TableBlock,
} from "../src/markdown";
import { stripAnsi } from "../src/plain";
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

  /**
   * "150000." alone lexes as an ordered list with one empty item. Drawing
   * nothing for it took a model's whole answer off the screen.
   */
  test("an item with no text still shows its marker", () => {
    expect(renderMarkdown("150000.")).toEqual(["150000."]);
    expect(renderMarkdown("-")).toEqual(["•"]);
    expect(renderMarkdown("1. a\n2.\n3. c")).toEqual(["1. a", "2.", "3. c"]);
  });

  test("a marker that is all there is reads as text, not as a dimmed marker", () => {
    expect(renderMarkdown("150000.", { theme: ansiTheme })).toEqual(["150000."]);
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

describe("tables and the width they are drawn at (§8.1)", () => {
  const WIDE = [
    "| Feature | Score | Why |",
    "|---|---|---|",
    `| Codebase | 8/10 | ${"clear boundaries between the core and its front ends ".repeat(2).trim()} |`,
    `| Usefulness | 7/10 | ${"the CLI and the TUI both work and sessions resume ".repeat(2).trim()} |`,
  ].join("\n");

  /** Where a line's column separators stand, in terminal columns. */
  const separators = (line: string): number[] => {
    const plain = stripAnsi(line);
    const at: number[] = [];
    let column = 0;
    for (const character of plain) {
      if (character === "│" || character === "┼") at.push(column);
      column += stringWidth(character);
    }
    return at;
  };

  /**
   * §M7.6, point 24: at its natural width the rule wrapped into rows of `─`
   * and the long cells ran back to column 0.
   */
  test("a table wider than the width is fitted to it, every line keeping its columns", () => {
    const lines = renderMarkdown(WIDE, { width: 50 });
    for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(50);
    const expected = separators(lines[0] ?? "");
    expect(expected).toHaveLength(2);
    for (const line of lines) expect(separators(line)).toEqual(expected);
  });

  test("long cells wrap inside their column, and a rule marks where each row ends", () => {
    const lines = renderMarkdown(WIDE, { width: 50 }).map(stripAnsi);
    const codebase = lines.findIndex((line) => line.startsWith("Codebase"));
    const usefulness = lines.findIndex((line) => line.startsWith("Usefulness"));
    // Wrapped over more than one line, and a rule before the next row.
    expect(usefulness - codebase).toBeGreaterThan(2);
    expect(lines[usefulness - 1]).toContain("┼");
    expect(lines.filter((line) => line.includes("┼"))).toHaveLength(2);
  });

  test("columns are measured in terminal columns, so wide characters line up", () => {
    const lines = renderMarkdown("| 名前 | x |\n|---|---|\n| 東京 | 1 |\n| a | 2 |");
    const expected = separators(lines[0] ?? "");
    for (const line of lines) expect(separators(line)).toEqual(expected);
  });

  test("a table that fits keeps the layout it always had", () => {
    expect(renderMarkdown("| a | bb |\n| --- | --- |\n| cccc | d |", { width: 80 })).toEqual(
      renderMarkdown("| a | bb |\n| --- | --- |\n| cccc | d |"),
    );
  });

  /**
   * A column narrower than its longest word breaks words in half — "Usefuln"
   * over "ess" — and a record reads better than a column of fragments.
   */
  test("a column that would have to break its words turns the rows into records", () => {
    // Wide enough for three columns of a few letters, not for "Usefulness".
    const lines = renderMarkdown(WIDE, { width: 28 }).map(stripAnsi);
    expect(lines).toContain("Feature:");
    expect(lines).toContain("  Usefulness");
  });

  /** Too narrow for columns: the records Codex and Claude Code fall back to. */
  test("with no room for its columns, each row becomes a record", () => {
    const lines = renderMarkdown(WIDE, { width: 12 }).map(stripAnsi);
    for (const line of lines) expect(stringWidth(line)).toBeLessThanOrEqual(12);
    expect(lines).toContain("Feature:");
    expect(lines).toContain("  Codebase");
    expect(lines.some((line) => line.includes("│"))).toBe(false);
  });

  /**
   * A host that wraps at paint time has no width to give, and a table fitted
   * to no width is exactly the bug. It gets the table instead, to fit later.
   */
  test("deferred, a table comes back as a block fitted when drawn", () => {
    const lines: MarkdownLine[] = renderMarkdown(`Before.\n\n${WIDE}\n\nAfter.`, { deferTables: true });
    const block = lines.find((line): line is TableBlock => typeof line !== "string");
    expect(block).toBeDefined();
    if (block === undefined) return;

    // Its rows at natural width are what the same table renders to without one.
    expect(block.rows).toEqual(renderMarkdown(WIDE));

    const fitted = block.fit(50);
    expect(fitted).toHaveLength(block.rows.length);
    for (const line of fitted.flat()) expect(stringWidth(line)).toBeLessThanOrEqual(50);
    // Asked again at the same width, as a frame does once per row, it is not redone.
    expect(block.fit(50)).toBe(fitted);
    expect(block.fit(70)).not.toBe(fitted);
  });

  test("deferred, the stream hands a table over as a block, in the tail too", () => {
    const prose = createProseStream({ deferTables: true });
    prose.push(`${WIDE}\n`);
    expect(prose.pending().some((line) => typeof line !== "string")).toBe(true);

    const settled = prose.push("\nAfter.");
    expect(settled.some((line) => typeof line !== "string")).toBe(true);
  });
});

describe("createProseStream", () => {
  /** A highlighter that counts, so a test can see when a code block is rendered. */
  const counting = () => {
    const calls: string[] = [];
    return {
      calls,
      highlight: (code: string) => {
        calls.push(code);
        return code === "" ? [] : code.split("\n");
      },
    };
  };

  test("pushing a document and flushing it gives the document rendered whole", () => {
    const prose = createProseStream({ width: 72 });
    const emitted: string[] = [];
    for (const character of DOCUMENT) emitted.push(...prose.push(character));
    emitted.push(...prose.flush());
    expect(emitted).toEqual(renderMarkdown(DOCUMENT, { width: 72 }));
  });

  /**
   * Line by line, not token by token (§8.1): until its line ends, a fragment
   * like `**wor` can still turn out to be bold, so it is held, not shown raw.
   */
  test("shows the block in progress a whole line at a time", () => {
    const prose = createProseStream();
    prose.push("Hello **wor");
    expect(prose.pending()).toEqual([]);
    expect(prose.holding()).toBe(true);

    prose.push("ld** and more.\n");
    expect(prose.pending()).toEqual(["Hello world and more."]);
    expect(prose.holding()).toBe(false);
  });

  test("an open code fence arrives line by line", () => {
    const prose = createProseStream();
    prose.push("```ts\nconst a = 1;\nconst b");
    expect(prose.pending()).toEqual(["const a = 1;"]);
    prose.push(" = 2;\n");
    expect(prose.pending()).toEqual(["const a = 1;", "const b = 2;"]);
  });

  test("hands back the same array until another line finishes", () => {
    const prose = createProseStream();
    prose.push("one line\nand half");
    const first = prose.pending();
    prose.push(" of the next");
    expect(prose.pending()).toBe(first);
    prose.push("\n");
    expect(prose.pending()).not.toBe(first);
  });

  /**
   * Until its delimiter row arrives, a table header lexes as a paragraph — so
   * showing finished lines as they come would flash `| flag | meaning |` raw
   * and then redraw it as a table.
   */
  test("never shows a table's pipes raw while it streams", () => {
    const prose = createProseStream();
    for (const character of DOCUMENT) {
      prose.push(character);
      expect(prose.pending().filter((line) => line.startsWith("|"))).toEqual([]);
    }
  });

  test("a table header waits for its delimiter row, a pipe in code does not", () => {
    const table = createProseStream();
    table.push("| a | b |\n");
    expect(table.pending()).toEqual([]);
    expect(table.holding()).toBe(true);
    table.push("| --- | --- |\n");
    expect(table.pending()[0]).toBe("a │ b");

    const code = createProseStream();
    code.push("```\na | b\n");
    expect(code.pending()).toEqual(["a | b"]);
  });

  /**
   * `push()` hands back settled blocks only, so rendering the block in progress
   * there is work thrown away — and for an open fence that work is a
   * highlighting pass over all of it, on every delta.
   */
  test("push never renders the block in progress", () => {
    const { calls, highlight } = counting();
    const prose = createProseStream({ highlight });
    for (const character of "```ts\nconst a = 1;\nconst b = 2;\n```\n") prose.push(character);
    expect(calls).toEqual([]);

    prose.push("\nAfter.");
    expect(calls).toEqual(["const a = 1;\nconst b = 2;"]);
  });

  test("a live tail renders an open fence once per finished line", () => {
    const { calls, highlight } = counting();
    const prose = createProseStream({ highlight });
    const source = "```ts\nconst a = 1;\nconst b = 2;\nconst c = 3;\n";
    for (const character of source) {
      prose.push(character);
      prose.pending();
    }
    // The opener, then one render per line of code.
    expect(calls).toHaveLength(4);
  });

  test("an answer that is only a number and a full stop comes out of the stream", () => {
    const prose = createProseStream();
    expect(prose.push("150000.")).toEqual([]);
    expect(prose.flush()).toEqual(["150000."]);
  });

  test("flush renders what was held, the unfinished line included", () => {
    const prose = createProseStream();
    prose.push("first\n\nsecond, not ended");
    expect(prose.pending()).toEqual([]);
    expect(prose.flush()).toEqual(["second, not ended"]);
    expect(prose.pending()).toEqual([]);
    expect(prose.holding()).toBe(false);
  });
});
