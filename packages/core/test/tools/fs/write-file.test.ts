import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { makeTempDir, toolContext } from "@wraith-ai/testing";
import { isAgentError } from "../../../src/errors";
import { writeFileTool } from "../../../src/tools/fs/write-file";

const dir = makeTempDir("wraith-write-");
afterAll(() => dir.cleanup());

const context = toolContext({ cwd: dir.path });

async function write(input: unknown) {
  return (await writeFileTool.execute(input, context)) as {
    path: string;
    lines: number;
    created: boolean;
  };
}

describe("write_file", () => {
  test("creates a file and the directories above it", async () => {
    const result = await write({ path: "src/new/a.ts", content: "export const a = 1;\n" });

    expect(result.created).toBe(true);
    expect(result.path).toBe("src/new/a.ts");
    expect(readFileSync(dir.file("src/new/a.ts"), "utf8")).toBe("export const a = 1;\n");
  });

  test("replacing an existing file is reported as such", async () => {
    await write({ path: "twice.txt", content: "first" });
    const second = await write({ path: "twice.txt", content: "second" });

    expect(second.created).toBe(false);
    expect(readFileSync(dir.file("twice.txt"), "utf8")).toBe("second");
  });

  test("counts lines the way read_file does", async () => {
    expect((await write({ path: "lines.txt", content: "a\nb\n" })).lines).toBe(2);
    expect((await write({ path: "lines.txt", content: "a\nb" })).lines).toBe(2);
    expect((await write({ path: "lines.txt", content: "" })).lines).toBe(0);
  });

  /**
   * The screen gets the diff; the model gets `output` alone, so the file must
   * not travel in it (§8.1).
   */
  test("reports what it did for the screen, and keeps it out of the output", async () => {
    await write({ path: "shown.txt", content: "one\ntwo\n" });
    const edits: unknown[] = [];
    const output = await writeFileTool.execute(
      { path: "shown.txt", content: "one\nTWO\n" },
      toolContext({ cwd: dir.path, showChange: (edit) => edits.push(edit) }),
    );

    expect(edits).toEqual([{ path: "shown.txt", before: "one\ntwo\n", after: "one\nTWO\n" }]);
    expect(JSON.stringify(output)).not.toContain("TWO");
  });

  test("previews the change without writing it", async () => {
    await write({ path: "untouched.txt", content: "old\n" });
    const preview = await writeFileTool.preview({ path: "untouched.txt", content: "new\n" }, context);

    expect(preview).toEqual({ path: "untouched.txt", before: "old\n", after: "new\n" });
    expect(readFileSync(dir.file("untouched.txt"), "utf8")).toBe("old\n");
  });

  /** Rewriting a CRLF file in LF turns every line into a change (gemini-cli keeps it too). */
  test("keeps the line ending of the file it replaces", async () => {
    dir.write({ "crlf.txt": "one\r\ntwo\r\n" });
    const edits: unknown[] = [];
    await writeFileTool.execute(
      { path: "crlf.txt", content: "one\nTWO\n" },
      toolContext({ cwd: dir.path, showChange: (edit) => edits.push(edit) }),
    );

    expect(readFileSync(dir.file("crlf.txt"), "utf8")).toBe("one\r\nTWO\r\n");
    expect(edits).toEqual([{ path: "crlf.txt", before: "one\r\ntwo\r\n", after: "one\r\nTWO\r\n" }]);
    const preview = await writeFileTool.preview({ path: "crlf.txt", content: "x\ny\n" }, context);
    expect(preview?.after).toBe("x\r\ny\r\n");
  });

  test("a new file is written as the model wrote it", async () => {
    await write({ path: "fresh.txt", content: "a\nb\n" });
    expect(readFileSync(dir.file("fresh.txt"), "utf8")).toBe("a\nb\n");
  });

  test("refuses to leave the workspace", async () => {
    try {
      await write({ path: "../escape.txt", content: "no" });
      throw new Error("expected a refusal");
    } catch (error) {
      expect(isAgentError(error) && error.code).toBe("tool/path-escape");
    }
  });

  test("is declared as a write, so the policy can stop it", () => {
    expect(writeFileTool.danger).toBe("write");
    expect(writeFileTool.resources({ path: "a.txt", content: "" })).toEqual({ paths: ["a.txt"] });
    // The path, and never the content: this line goes to a screen and into an
    // event, so a file body here would travel to both (§5.4).
    expect(writeFileTool.describe({ path: "a.txt", content: "hello" })).toBe("a.txt");
    expect(writeFileTool.describeResult({ path: "a.txt", lines: 38, created: true })).toBe(
      "created, 38 lines",
    );
    expect(writeFileTool.describeResult({ path: "a.txt", lines: 1, created: false })).toBe(
      "written, 1 line",
    );
    // A log written before lines were counted still reads, rather than saying "undefined lines".
    expect(writeFileTool.describeResult({ path: "a.txt", bytes: 5, created: true })).toBe(
      "created, 5 bytes",
    );
  });
});
