import { describe, expect, test } from "bun:test";
import { Glob } from "bun";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * Guard on the comments in `src/`. A comment says what the code does and the
 * rules it keeps: it does not point at a document the repository does not
 * hold, and it does not run to an essay.
 */

const repoRoot = resolve(import.meta.dir, "..", "..", "..");

const ROOTS = [
  "packages/core/src",
  "packages/agents/src",
  "packages/ui-kit/src",
  "packages/testing/src",
  "apps/cli/src",
  "apps/tui/src",
];

/** Lines of text in one comment. A contract with several rules fits in this. */
const MAX_COMMENT_LINES = 12;

/** Spelled as an escape so that this file does not match its own search. */
const SECTION_SIGN = "§";

interface Comment {
  /** The line the comment starts on, counted from 1. */
  line: number;
  /** Lines that carry words: the opening, closing and blank lines do not count. */
  size: number;
}

/** Whole-line comments only: a block comment, or a run of `//` lines. */
function commentsOf(source: string): Comment[] {
  const lines = source.split("\n");
  const comments: Comment[] = [];
  let index = 0;

  while (index < lines.length) {
    const first = (lines[index] ?? "").trim();
    const block = first.startsWith("/*");
    if (!block && !first.startsWith("//")) {
      index += 1;
      continue;
    }

    const start = index;
    let size = 0;
    for (;;) {
      const text = (lines[index] ?? "").trim();
      if (text.replace(/^\/\*+|\*+\/$|^\*+|^\/\/+/g, "").trim() !== "") size += 1;
      index += 1;
      if (index >= lines.length) break;
      if (block ? text.includes("*/") : !(lines[index] ?? "").trim().startsWith("//")) break;
    }
    comments.push({ line: start + 1, size });
  }

  return comments;
}

const files = ROOTS.flatMap((root) =>
  [...new Glob("**/*.{ts,tsx}").scanSync({ cwd: join(repoRoot, root) })].map(
    (file) => `${root}/${file.replaceAll("\\", "/")}`,
  ),
);

describe("comments in src", () => {
  test("the guard scans files", () => {
    expect(files.length).toBeGreaterThan(0);
  });

  test("none points at a section of a document", () => {
    const found: string[] = [];
    for (const file of files) {
      const lines = readFileSync(join(repoRoot, file), "utf8").split("\n");
      for (const [index, line] of lines.entries()) {
        if (line.includes(SECTION_SIGN)) found.push(`${file}:${String(index + 1)}`);
      }
    }
    expect(found).toEqual([]);
  });

  test(`none runs past ${String(MAX_COMMENT_LINES)} lines of text`, () => {
    const found: string[] = [];
    for (const file of files) {
      for (const comment of commentsOf(readFileSync(join(repoRoot, file), "utf8"))) {
        if (comment.size > MAX_COMMENT_LINES) {
          found.push(`${file}:${String(comment.line)} (${String(comment.size)} lines)`);
        }
      }
    }
    expect(found).toEqual([]);
  });

  test("a comment is measured by its lines of text", () => {
    const thirteen = Array.from({ length: 13 }, (_, line) => ` * line ${String(line)}`);
    const block = ["/**", ...thirteen, " *", " */", "const x = 1;"].join("\n");
    expect(commentsOf(block)).toEqual([{ line: 1, size: 13 }]);

    expect(commentsOf("// one\n// two\n//\nconst x = 1;\n// three")).toEqual([
      { line: 1, size: 2 },
      { line: 5, size: 1 },
    ]);
  });
});
