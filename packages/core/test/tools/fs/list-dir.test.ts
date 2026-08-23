import { afterAll, describe, expect, test } from "bun:test";
import { makeTempDir, toolContext } from "@wraith-ai/testing";
import { isAgentError } from "../../../src/errors";
import { listDirTool } from "../../../src/tools/fs/list-dir";

const dir = makeTempDir("wraith-list-");
afterAll(() => dir.cleanup());

dir.write({
  "README.md": "#",
  "src/a.ts": "",
  "src/deep/b.ts": "",
  "node_modules/pkg/index.js": "",
});

const context = toolContext({ cwd: dir.path });

async function list(input: unknown) {
  return (await listDirTool.execute(input, context)) as {
    path: string;
    entries: { path: string; type: string }[];
    truncated: boolean;
  };
}

describe("list_dir", () => {
  test("lists one level by default", async () => {
    const result = await list({});
    expect(result.entries.map((entry) => entry.path).sort()).toEqual([
      "README.md",
      "node_modules",
      "src",
    ]);
    expect(result.entries.find((entry) => entry.path === "src")?.type).toBe("directory");
  });

  test("descends when asked", async () => {
    const paths = (await list({ depth: 3 })).entries.map((entry) => entry.path);
    expect(paths).toContain("src/deep/b.ts");
  });

  test("does not descend into node_modules, but does mention it", async () => {
    const paths = (await list({ depth: 3 })).entries.map((entry) => entry.path);
    expect(paths).toContain("node_modules");
    expect(paths.some((path) => path.startsWith("node_modules/"))).toBe(false);
  });

  test("a file is not a directory", async () => {
    try {
      await list({ path: "README.md" });
      throw new Error("expected a refusal");
    } catch (error) {
      expect(isAgentError(error) && error.code).toBe("tool/failed");
    }
  });
});
