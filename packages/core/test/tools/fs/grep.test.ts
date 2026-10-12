import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { makeTempDir, toolContext } from "@wraith-ai/testing";
import { isAgentError } from "../../../src/errors";
import { runProcess } from "../../../src/tools/bin";
import { createGrepTool, grepTool, parseRipgrepJson } from "../../../src/tools/fs/grep";

/**
 * L3 — parsing is tested against captured output so it runs everywhere, and the
 * end-to-end path runs only where ripgrep is installed. The point is
 * that we do not substitute something else when it is missing.
 */

const hasRipgrep = ((): boolean => {
  try {
    return spawnSync("rg", ["--version"]).status === 0;
  } catch {
    return false;
  }
})();

const dir = makeTempDir("wraith-grep-");
afterAll(() => dir.cleanup());

dir.write({
  ".gitignore": "ignored/\n",
  "src/a.ts": "const needle = 1;\nconst other = 2;\n",
  "src/b.ts": "// no match here\n",
  "src/deep/c.ts": "const needle = 3;\n",
  "ignored/d.ts": "const needle = 4;\n",
  "src/many.ts": Array.from({ length: 30 }, (_, index) => `const repeated${String(index)} = 0;\n`).join(""),
});

const context = toolContext({ cwd: dir.path });

async function grep(input: unknown) {
  return (await grepTool.execute(input, context)) as {
    matches: { path: string; line: number; column: number; text: string }[];
    matchCount: number;
    truncated: boolean;
  };
}

describe("parseRipgrepJson", () => {
  const line = (data: unknown) => `${JSON.stringify({ type: "match", data })}\n`;

  const output = [
    `${JSON.stringify({ type: "begin", data: { path: { text: "src/a.ts" } } })}\n`,
    line({
      path: { text: "src/a.ts" },
      lines: { text: "const needle = 1;\n" },
      line_number: 1,
      submatches: [{ match: { text: "needle" }, start: 6, end: 12 }],
    }),
    `${JSON.stringify({ type: "summary", data: {} })}\n`,
  ].join("");

  test("keeps the data and drops the rendering", () => {
    const parsed = parseRipgrepJson(output, 10);
    expect(parsed.matches).toEqual([
      { path: "src/a.ts", line: 1, column: 7, text: "const needle = 1;" },
    ]);
    expect(parsed.truncated).toBe(false);
  });

  test("stops at the limit and says so", () => {
    const many = Array.from({ length: 5 }, (_, index) =>
      line({
        path: { text: "src/a.ts" },
        lines: { text: `hit ${String(index)}\n` },
        line_number: index + 1,
        submatches: [{ start: 0 }],
      }),
    ).join("");

    const parsed = parseRipgrepJson(many, 2);
    expect(parsed.matches).toHaveLength(2);
    expect(parsed.truncated).toBe(true);
  });

  test("ignores event types it does not know and unparsable lines", () => {
    const parsed = parseRipgrepJson(`not json\n${JSON.stringify({ type: "future" })}\n`, 10);
    expect(parsed.matches).toEqual([]);
  });
});

describe("what the call says it touches", () => {
  /** `?? "."` lets an empty string through; the policy would match on it. */
  test("an empty path is the root, in the claim and on the line", () => {
    expect(grepTool.resources({ pattern: "TODO", path: "" })).toEqual({ paths: ["."] });
    expect(grepTool.describe({ pattern: "TODO", path: "" })).toBe("TODO");
    expect(grepTool.describe({ pattern: "TODO", path: "src" })).toBe("TODO in src");
  });
});

describe("which ripgrep the tool actually runs", () => {
  /**
   * From the tool's side: a bundled copy that cannot be
   * executed must not end the search. The unpack has already succeeded by this
   * point — the file is simply not runnable — which is precisely the shape of
   * the reports comparable tools collect, and it is silent.
   */
  test.if(hasRipgrep)("a bundled copy that will not run falls back to PATH", async () => {
    const tool = createGrepTool({
      resolve: async () => ({
        mode: "bundled",
        path: join(dir.path, "no-such-rg"),
        version: "14.1.1",
      }),
    });

    const result = (await tool.execute({ pattern: "needle" }, context)) as { matchCount: number };
    expect(result.matchCount).toBe(2);
  });

  /**
   * And the other half: a path the user wrote down is not second-guessed. If
   * `tools.ripgrepPath` is wrong they need to hear about it, because the
   * alternative is a configuration that appears to work and never applies.
   */
  test("a configured path that will not run is an error, not a quiet fallback", async () => {
    const tool = createGrepTool({
      resolve: async () => ({ mode: "configured", path: join(dir.path, "no-such-rg") }),
    });

    try {
      await tool.execute({ pattern: "needle" }, context);
      throw new Error("expected a refusal");
    } catch (error) {
      expect(isAgentError(error) && error.code).toBe("tool/missing-binary");
      expect(isAgentError(error) && error.message).toContain("tools.ripgrepPath");
    }
  });
});

describe("a missing binary", () => {
  test("is a readable error, not a stack trace", async () => {
    try {
      await runProcess({
        command: "wraith-no-such-binary",
        cwd: dir.path,
        timeoutMs: 5_000,
        maxOutputBytes: 1_024,
        install: "Install it first.",
      });
      throw new Error("expected a refusal");
    } catch (error) {
      expect(isAgentError(error) && error.code).toBe("tool/missing-binary");
      expect(isAgentError(error) && error.message).toContain("Install it first.");
    }
  });
});

describe.if(hasRipgrep)("grep against ripgrep", () => {
  test("finds matches and reports where they are", async () => {
    const result = await grep({ pattern: "needle" });

    expect(result.matches.map((match) => match.path).sort()).toEqual([
      "src/a.ts",
      "src/deep/c.ts",
    ]);

    // ripgrep searches in parallel, so the order of files is not ours to assume.
    const first = result.matches.find((match) => match.path === "src/a.ts");
    expect(first?.line).toBe(1);
    expect(first?.column).toBe(7);
    expect(first?.text).toBe("const needle = 1;");
  });

  test("respects .gitignore by default and not when told otherwise", async () => {
    expect((await grep({ pattern: "needle" })).matchCount).toBe(2);
    expect((await grep({ pattern: "needle", no_ignore: true })).matchCount).toBe(3);
  });

  test("narrows to a subdirectory and to a glob", async () => {
    expect((await grep({ pattern: "needle", path: "src/deep" })).matchCount).toBe(1);
    expect((await grep({ pattern: "needle", glob: "b.ts" })).matchCount).toBe(0);
  });

  test("no match is an empty result, not an error", async () => {
    const result = await grep({ pattern: "haystack" });
    expect(result.matches).toEqual([]);
    expect(result.truncated).toBe(false);
  });

  // ripgrep counts its limit per file, so one file can use it up exactly.
  test("says it stopped early when a single file holds more than the limit", async () => {
    const cut = await grep({ pattern: "repeated", limit: 10 });
    expect(cut.matchCount).toBe(10);
    expect(cut.truncated).toBe(true);

    const whole = await grep({ pattern: "repeated", limit: 30 });
    expect(whole.matchCount).toBe(30);
    expect(whole.truncated).toBe(false);
  });

  test("a broken pattern fails with the reason ripgrep gave", async () => {
    try {
      await grep({ pattern: "([unclosed" });
      throw new Error("expected a refusal");
    } catch (error) {
      expect(isAgentError(error) && error.code).toBe("tool/failed");
    }
  });
});
