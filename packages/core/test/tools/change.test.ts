import { describe, expect, test } from "bun:test";
import { compactChange } from "../../src/tools/change";

const numbered = (count: number, from = 1): string =>
  Array.from({ length: count }, (_, index) => `line ${String(from + index)}`).join("\n");

describe("compactChange", () => {
  test("keeps the changed lines and three either side, and says where they start", () => {
    const before = `${numbered(20)}\n`;
    const after = before.replace("line 10\n", "line ten\n");

    const change = compactChange({ path: "a.txt", before, after });

    expect(change.startLine).toBe(7);
    expect(change.before).toBe(numbered(7, 7));
    expect(change.after).toBe(["line 7", "line 8", "line 9", "line ten", "line 11", "line 12", "line 13"].join("\n"));
    expect(change.cut).toBeUndefined();
    // What sits above, for a highlighter to read and a screen never to draw.
    expect(change.lead).toBe(numbered(6));
  });

  test("a new file is all additions from line 1", () => {
    const change = compactChange({ path: "new.txt", before: "", after: "a\nb\n" });
    expect(change).toEqual({ path: "new.txt", startLine: 1, before: "", after: "a\nb" });
  });

  test("drops carriage returns, which would overwrite a terminal line", () => {
    const change = compactChange({ path: "w.txt", before: "a\r\nb\r\n", after: "a\r\nc\r\n" });
    expect(change.after).not.toContain("\r");
  });

  test("a huge change is capped on both sides and marked as cut", () => {
    const change = compactChange({ path: "big.txt", before: "", after: numbered(5_000) });
    expect(change.after.split("\n")).toHaveLength(200);
    expect(change.cut).toBe(true);
  });
});
