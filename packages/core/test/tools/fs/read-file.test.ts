import { afterAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { makeTempDir, toolContext } from "@wraith-ai/testing";
import { isAgentError } from "../../../src/errors";
import { readFileTool } from "../../../src/tools/fs/read-file";

/** L3 — a real filesystem, because the bugs worth catching are the ones a mock agrees with. */

const dir = makeTempDir("wraith-read-");
afterAll(() => dir.cleanup());

dir.write({
  "notes.txt": "alpha\nbravo\ncharlie\n",
  "src/deep/a.ts": "export const a = 1;\n",
});

const context = toolContext({ cwd: dir.path });

async function read(input: unknown) {
  return (await readFileTool.execute(input, context)) as {
    path: string;
    content: string;
    startLine: number;
    lineCount: number;
    totalLines: number | null;
    truncated: boolean;
  };
}

async function refusal(input: unknown): Promise<string> {
  try {
    await readFileTool.execute(input, context);
  } catch (error) {
    if (isAgentError(error)) return error.code;
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("read_file", () => {
  test("returns the contents and a workspace-relative path", async () => {
    const result = await read({ path: "src/deep/a.ts" });
    expect(result.content).toBe("export const a = 1;");
    expect(result.path).toBe("src/deep/a.ts");
    expect(result.truncated).toBe(false);
  });

  test("counts a trailing newline as a terminator, not an extra line", async () => {
    const result = await read({ path: "notes.txt" });
    expect(result.totalLines).toBe(3);
    expect(result.lineCount).toBe(3);
    expect(result.content).toBe("alpha\nbravo\ncharlie");
  });

  test("pages with offset and limit, and says so when more is left", async () => {
    const result = await read({ path: "notes.txt", offset: 2, limit: 1 });
    expect(result.content).toBe("bravo");
    expect(result.startLine).toBe(2);
    expect(result.lineCount).toBe(1);
    expect(result.truncated).toBe(true);
  });

  test("reading past the end is empty rather than an error", async () => {
    const result = await read({ path: "notes.txt", offset: 99 });
    expect(result.lineCount).toBe(0);
    expect(result.truncated).toBe(false);
  });

  test("refuses to leave the workspace", async () => {
    expect(await refusal({ path: "../outside.txt" })).toBe("tool/path-escape");
  });

  /**
   * The window follows the offset. It used to read the first 512 KB and slice
   * lines out of that, so everything past the cap answered with an empty page —
   * no error, no line count, and `offset` documented as the way through a long
   * file.
   */
  test("pages past the byte cap instead of answering with nothing", async () => {
    const line = (n: number) => `line ${String(n).padStart(6, "0")} ${"x".repeat(40)}`;
    const big = Array.from({ length: 30_000 }, (_, index) => line(index + 1)).join("\n");
    dir.write({ "big.log": `${big}\n` });

    // Line 25 000 sits around 1.4 MB in, well past the 512 KB the old window held.
    const far = await read({ path: "big.log", offset: 25_000, limit: 2 });
    expect(far.content.split("\n")[0]).toBe(line(25_000));
    expect(far.lineCount).toBe(2);
    expect(far.truncated).toBe(true);

    const end = await read({ path: "big.log", offset: 29_999, limit: 5 });
    expect(end.lineCount).toBe(2);
    // Reaching the end means the count is real, so "there is no line 40 000" is
    // something the model can tell from the answer.
    expect(end.totalLines).toBe(30_000);
    expect(end.truncated).toBe(false);

    const past = await read({ path: "big.log", offset: 40_000 });
    expect(past.lineCount).toBe(0);
    expect(past.totalLines).toBe(30_000);
  }, 20_000);

  test("keeps a huge single line bounded rather than holding it whole", async () => {
    dir.write({ "min.js": `${"a".repeat(900_000)}\nsecond\n` });

    const result = await read({ path: "min.js" });
    expect(result.content).toContain("… [line truncated]");
    expect(result.content.length).toBeLessThan(3_000);
    // 900 KB of file, two lines: the scan still reached the end, so the count
    // is real. Size alone never decided this.
    expect(result.totalLines).toBe(2);
    expect(result.truncated).toBe(false);
  });

  test("a character split across two reads survives", async () => {
    // 64 KB chunks, so a two-byte character lands on the boundary.
    dir.write({ "utf8.txt": `${"ą".repeat(40_000)}\nżółw\n` });

    const result = await read({ path: "utf8.txt" });
    expect(result.content).toContain("żółw");
    expect(result.content).not.toContain("�");
  });

  test("refuses a binary file instead of feeding it to the model", async () => {
    writeFileSync(dir.file("logo.bin"), Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02]));
    expect(await refusal({ path: "logo.bin" })).toBe("tool/binary-file");
  });

  test("a directory and a missing file both fail readably", async () => {
    expect(await refusal({ path: "src" })).toBe("tool/failed");
    expect(await refusal({ path: "nope.txt" })).toBe("tool/failed");
  });

  test("input is validated before anything is touched", async () => {
    expect(await refusal({ path: 42 })).toBe("tool/invalid-input");
    expect(await refusal({})).toBe("tool/invalid-input");
  });

  test("declares the path it would touch, for the policy", () => {
    expect(readFileTool.resources({ path: "notes.txt" })).toEqual({ paths: ["notes.txt"] });
    expect(readFileTool.danger).toBe("read");
  });
});
