import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { makeTempDir, toolContext } from "@wraith-ai/testing";
import { isAgentError } from "../../../src/errors";
import { editFileTool } from "../../../src/tools/fs/edit-file";

const dir = makeTempDir("wraith-edit-");
afterAll(() => dir.cleanup());

const context = toolContext({ cwd: dir.path });

const ORIGINAL = ["const a = 1;", "const b = 2;", "const a = 1;", ""].join("\n");

beforeEach(() => {
  dir.write({ "code.ts": ORIGINAL, "unique.ts": "const only = 1;\n" });
});

async function edit(input: unknown) {
  return (await editFileTool.execute(input, context)) as { path: string; replacements: number };
}

async function refusal(input: unknown): Promise<string> {
  try {
    await editFileTool.execute(input, context);
  } catch (error) {
    if (isAgentError(error)) return error.code;
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("edit_file", () => {
  test("previews the edit without making it, and reports the real one for the screen", async () => {
    const input = { path: "unique.ts", old_string: "const only = 1;", new_string: "const only = 2;" };

    const preview = await editFileTool.preview(input, context);
    expect(preview).toEqual({
      path: "unique.ts",
      before: "const only = 1;\n",
      after: "const only = 2;\n",
    });
    expect(readFileSync(dir.file("unique.ts"), "utf8")).toBe("const only = 1;\n");

    const shown: unknown[] = [];
    const output = await editFileTool.execute(
      input,
      toolContext({ cwd: dir.path, showChange: (change) => shown.push(change) }),
    );
    expect(shown).toEqual([preview]);
    // The model's answer stays one line; the file never rides in it (§8.1).
    expect(output).toEqual({ path: "unique.ts", replacements: 1 });
  });

  test("replaces a unique match", async () => {
    const result = await edit({
      path: "unique.ts",
      old_string: "const only = 1;",
      new_string: "const only = 2;",
    });

    expect(result.replacements).toBe(1);
    expect(readFileSync(dir.file("unique.ts"), "utf8")).toBe("const only = 2;\n");
  });

  test("refuses an ambiguous match instead of guessing", async () => {
    expect(
      await refusal({ path: "code.ts", old_string: "const a = 1;", new_string: "const a = 9;" }),
    ).toBe("tool/failed");
    expect(readFileSync(dir.file("code.ts"), "utf8")).toBe(ORIGINAL);
  });

  test("replace_all takes every occurrence and counts them", async () => {
    const result = await edit({
      path: "code.ts",
      old_string: "const a = 1;",
      new_string: "const a = 9;",
      replace_all: true,
    });

    expect(result.replacements).toBe(2);
    expect(readFileSync(dir.file("code.ts"), "utf8")).not.toContain("const a = 1;");
  });

  test("a missing match is a result the model can act on", async () => {
    expect(
      await refusal({ path: "code.ts", old_string: "nowhere", new_string: "x" }),
    ).toBe("tool/failed");
  });

  test("dollar signs in the replacement are literal, not patterns", async () => {
    await edit({ path: "unique.ts", old_string: "1", new_string: "$& $1 $$" });
    expect(readFileSync(dir.file("unique.ts"), "utf8")).toBe("const only = $& $1 $$;\n");
  });

  test("an edit that changes nothing is rejected", async () => {
    expect(await refusal({ path: "unique.ts", old_string: "x", new_string: "x" })).toBe(
      "tool/invalid-input",
    );
  });

  test("refuses to leave the workspace", async () => {
    expect(await refusal({ path: "../x.ts", old_string: "a", new_string: "b" })).toBe(
      "tool/path-escape",
    );
  });
});

/**
 * Git for Windows checks out with `core.autocrlf=true`, so any repo without an
 * `eol=lf` rule is CRLF on disk — while the model writes `\n` whatever it read.
 * Claude Code shipped this bug too (anthropics/claude-code#27718).
 */
describe("edit_file on a CRLF file", () => {
  const CRLF = "function f() {\r\n  return 1;\r\n}\r\n";

  beforeEach(() => {
    dir.write({ "crlf.ts": CRLF, "mixed.ts": "a();\r\nb();\nc();\n" });
  });

  const content = (name: string) => readFileSync(dir.file(name), "utf8");

  test("a multi-line old_string written with \\n still matches", async () => {
    await edit({
      path: "crlf.ts",
      old_string: "function f() {\n  return 1;",
      new_string: "function f() {\n  return 2;",
    });
    expect(content("crlf.ts")).toBe("function f() {\r\n  return 2;\r\n}\r\n");
  });

  test("new lines are written in the file's own ending", async () => {
    await edit({
      path: "crlf.ts",
      old_string: "  return 1;",
      new_string: "  const x = 1;\n  return x;",
    });
    expect(content("crlf.ts")).toBe("function f() {\r\n  const x = 1;\r\n  return x;\r\n}\r\n");
  });

  test("an old_string copied with its \\r\\n still matches", async () => {
    await edit({ path: "crlf.ts", old_string: "{\r\n  return 1;", new_string: "{\n  return 3;" });
    expect(content("crlf.ts")).toBe("function f() {\r\n  return 3;\r\n}\r\n");
  });

  test("replace_all counts across the file the same way", async () => {
    dir.write({ "twice.ts": "a\r\nb\r\na\r\nb\r\n" });
    const result = await edit({
      path: "twice.ts",
      old_string: "a\nb",
      new_string: "c\nd",
      replace_all: true,
    });
    expect(result.replacements).toBe(2);
    expect(content("twice.ts")).toBe("c\r\nd\r\nc\r\nd\r\n");
  });

  test("in a mixed file, the LF lines can still be edited, and nothing else moves", async () => {
    await edit({ path: "mixed.ts", old_string: "b();\nc();", new_string: "b();\nd();" });
    expect(content("mixed.ts")).toBe("a();\r\nb();\nd();\n");
  });

  test("the preview shows the edit that will be written", async () => {
    const input = { path: "crlf.ts", old_string: "return 1;\n}", new_string: "return 2;\n}" };
    const preview = await editFileTool.preview(input, context);
    expect(preview?.after).toBe("function f() {\r\n  return 2;\r\n}\r\n");
  });

  test("an LF file stays LF even when the model sends \\r\\n", async () => {
    await edit({ path: "unique.ts", old_string: "const only = 1;", new_string: "a;\r\nb;" });
    expect(content("unique.ts")).toBe("a;\nb;\n");
  });
});
