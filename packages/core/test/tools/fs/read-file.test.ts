import { afterAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { makeTempDir, pngBytes, toolContext } from "@wraith-ai/testing";
import { type Attachment, MAX_IMAGE_BASE64, imageFromBytes } from "../../../src/agent/attachments";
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
    notice?: string;
  };
}

async function failure(input: unknown): Promise<unknown> {
  return readFileTool.execute(input, context).catch((error: unknown) => error);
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
    expect(result.content).toBe("1\texport const a = 1;");
    expect(result.path).toBe("src/deep/a.ts");
    expect(result.truncated).toBe(false);
    expect(result.notice).toBeUndefined();
  });

  test("counts a trailing newline as a terminator, not an extra line", async () => {
    const result = await read({ path: "notes.txt" });
    expect(result.totalLines).toBe(3);
    expect(result.lineCount).toBe(3);
    expect(result.content).toBe("1\talpha\n2\tbravo\n3\tcharlie");
  });

  test("pages with offset and limit, and says where to continue", async () => {
    const result = await read({ path: "notes.txt", offset: 2, limit: 1 });
    expect(result.content).toBe("2\tbravo");
    expect(result.startLine).toBe(2);
    expect(result.lineCount).toBe(1);
    expect(result.truncated).toBe(true);
    expect(result.notice).toBe("Showing lines 2-2 of 3. Use offset=3 to continue.");
  });

  test("reading past the end fails and says how long the file is", async () => {
    const error = await failure({ path: "notes.txt", offset: 99 });
    expect(isAgentError(error) && error.code).toBe("tool/failed");
    expect(isAgentError(error) && error.message).toContain("(3 lines)");
  });

  test("stops at the byte cap well before the line cap, and still counts the file", async () => {
    // 1500 lines of 100 bytes: 150 KB, over the 50 KB cap but under the counting one.
    dir.write({ "wide.txt": `${Array.from({ length: 1_500 }, () => "y".repeat(99)).join("\n")}\n` });

    const result = await read({ path: "wide.txt" });
    expect(result.lineCount).toBeLessThan(600);
    expect(result.totalLines).toBe(1_500);
    expect(result.notice).toBe(
      `Showing lines 1-${String(result.lineCount)} of 1500. Use offset=${String(result.lineCount + 1)} to continue.`,
    );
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
    expect(far.content.split("\n")[0]).toBe(`25000\t${line(25_000)}`);
    expect(far.lineCount).toBe(2);
    expect(far.truncated).toBe(true);
    // Too big to count to the end, so the notice cannot say "of N".
    expect(far.notice).toBe("Showing lines 25000-25001. Use offset=25002 to continue.");

    const end = await read({ path: "big.log", offset: 29_999, limit: 5 });
    expect(end.lineCount).toBe(2);
    expect(end.totalLines).toBe(30_000);
    expect(end.truncated).toBe(false);

    // Reaching the end means the count is real, so the refusal can carry it.
    const past = await failure({ path: "big.log", offset: 40_000 });
    expect(isAgentError(past) && past.message).toContain("(30000 lines)");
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

  test("an image comes back as the image, beside a line that says what it is", async () => {
    writeFileSync(dir.file("shot.png"), pngBytes(1280, 720));
    const attached: Attachment[] = [];
    const output = await readFileTool.execute(
      { path: "shot.png" },
      toolContext({ cwd: dir.path, attach: (image) => attached.push(image) }),
    );

    expect(output).toEqual({ path: "shot.png", image: "image/png, 1280×720, 33 B" });
    expect(attached).toEqual([imageFromBytes(pngBytes(1280, 720))]);
    expect(readFileTool.describeResult(output)).toBe("image/png, 1280×720, 33 B");
  });

  test("an image over the limit is refused before it is read", async () => {
    const big = Buffer.alloc(MAX_IMAGE_BASE64);
    Buffer.from(pngBytes()).copy(big);
    writeFileSync(dir.file("huge.png"), big);
    expect(await refusal({ path: "huge.png" })).toBe("attachment/too-large");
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

  test("the call line names the lines the model asked for", () => {
    expect(readFileTool.describe({ path: "a.ts" })).toBe("a.ts");
    expect(readFileTool.describe({ path: "a.ts", offset: 150, limit: 95 })).toBe("a.ts, lines 150-244");
    expect(readFileTool.describe({ path: "a.ts", offset: 150 })).toBe("a.ts, from line 150");
    expect(readFileTool.describe({ path: "a.ts", limit: 50 })).toBe("a.ts, lines 1-50");
  });

  test("the result line says how much of the file came back", async () => {
    const part = await read({ path: "notes.txt", offset: 2, limit: 1 });
    expect(readFileTool.describeResult(part)).toBe("1 of 3 lines");
    expect(readFileTool.describeResult(await read({ path: "notes.txt" }))).toBe("3 lines");
  });
});
