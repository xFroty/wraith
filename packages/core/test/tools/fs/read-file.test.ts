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
