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
    bytes: number;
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

  test("counts bytes, not characters", async () => {
    const result = await write({ path: "utf8.txt", content: "łódź" });
    expect(result.bytes).toBe(7);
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
    expect(writeFileTool.describeResult({ path: "a.txt", bytes: 5, created: true })).toBe(
      "created, 5 bytes",
    );
  });
});
