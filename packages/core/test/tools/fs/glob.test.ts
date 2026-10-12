import { afterAll, describe, expect, test } from "bun:test";
import { makeTempDir, toolContext } from "@wraith-ai/testing";
import { globTool } from "../../../src/tools/fs/glob";

const dir = makeTempDir("wraith-glob-");
afterAll(() => dir.cleanup());

dir.write({
  "README.md": "",
  "src/a.ts": "",
  "src/b.tsx": "",
  "src/deep/c.ts": "",
  "docs/d.md": "",
  "node_modules/pkg/index.ts": "",
});

const context = toolContext({ cwd: dir.path });

async function glob(input: unknown) {
  return (await globTool.execute(input, context)) as {
    files: string[];
    truncated: boolean;
  };
}

describe("glob", () => {
  test("matches across directories", async () => {
    expect((await glob({ pattern: "src/**/*.ts" })).files).toEqual(["src/a.ts", "src/deep/c.ts"]);
  });

  /** `?? "."` lets an empty string through; the policy would match on it. */
  test("an empty path claims the root", () => {
    expect(globTool.resources({ pattern: "**/*.ts", path: "" })).toEqual({ paths: ["."] });
  });

  test("a leading ./ changes nothing", async () => {
    expect((await glob({ pattern: "./src/**/*.ts" })).files).toEqual(["src/a.ts", "src/deep/c.ts"]);
    expect((await glob({ pattern: "./*.md" })).files).toEqual(["README.md"]);
  });

  test("understands brace alternatives", async () => {
    expect((await glob({ pattern: "src/*.{ts,tsx}" })).files).toEqual(["src/a.ts", "src/b.tsx"]);
  });

  test("skips node_modules unless the pattern asks for it", async () => {
    expect((await glob({ pattern: "**/*.ts" })).files).not.toContain("node_modules/pkg/index.ts");
    expect((await glob({ pattern: "node_modules/**/*.ts" })).files).toEqual([
      "node_modules/pkg/index.ts",
    ]);
  });

  test("searches inside a subdirectory when given one", async () => {
    expect((await glob({ pattern: "*.ts", path: "src" })).files).toEqual(["src/a.ts"]);
  });

  test("says when it stopped early", async () => {
    const result = await glob({ pattern: "**/*", limit: 2 });
    expect(result.files).toHaveLength(2);
    expect(result.truncated).toBe(true);
  });

  test("no match is an empty list, not a failure", async () => {
    expect((await glob({ pattern: "**/*.py" })).files).toEqual([]);
  });
});
