import { describe, expect, test } from "bun:test";
import { couldMatchInside, matchGlob } from "../src/glob";

/**
 * L1 — one glob engine serves both permission rules and the `glob` tool, so a
 * mistake here changes what an agent is allowed to touch. That makes these the
 * cheapest tests in the suite and among the most valuable.
 */

describe("matchGlob", () => {
  const cases: [pattern: string, value: string, expected: boolean][] = [
    ["*.ts", "index.ts", true],
    ["*.ts", "src/index.ts", false],
    ["src/*", "src/index.ts", true],
    ["src/*", "src/deep/index.ts", false],
    ["src/**", "src/deep/index.ts", true],
    ["src/**", "src", false],
    ["src/**", "srcx/a.ts", false],
    ["**/*.ts", "index.ts", true],
    ["**/*.ts", "a/b/c/index.ts", true],
    ["**/*.ts", "a/b/c/index.tsx", false],
    ["a/**/b", "a/b", true],
    ["a/**/b", "a/x/y/b", true],
    ["a/**/b", "a/x/c", false],
    ["*.{ts,tsx}", "a.tsx", true],
    ["*.{ts,tsx}", "a.js", false],
    ["file?.txt", "file1.txt", true],
    ["file?.txt", "file12.txt", false],
    ["[abc].ts", "b.ts", true],
    ["[!abc].ts", "b.ts", false],
    ["[!abc].ts", "d.ts", true],
    [".git/**", ".git/config", true],
    ["node_modules/**", "src/node_modules/x", false],
  ];

  for (const [pattern, value, expected] of cases) {
    test(`${pattern} ${expected ? "matches" : "does not match"} ${value}`, () => {
      expect(matchGlob(pattern, value)).toBe(expected);
    });
  }

  test("a literal dot is not a wildcard", () => {
    expect(matchGlob("a.ts", "axts")).toBe(false);
  });

  test("an unbalanced brace does not blow up the expression", () => {
    expect(() => matchGlob("a{b", "a{b")).not.toThrow();
  });
});

describe("flat mode", () => {
  test("treats a slash as an ordinary character, which commands need", () => {
    expect(matchGlob("rm *", "rm -rf /", "flat")).toBe(true);
    expect(matchGlob("rm *", "rm -rf /", "path")).toBe(false);
    expect(matchGlob("git *", "git commit -m x", "flat")).toBe(true);
  });
});

describe("couldMatchInside", () => {
  test("keeps a walk out of directories that cannot contain a match", () => {
    expect(couldMatchInside("src/**/*.ts", "src")).toBe(true);
    expect(couldMatchInside("src/**/*.ts", "src/deep")).toBe(true);
    expect(couldMatchInside("src/**/*.ts", "docs")).toBe(false);
  });

  test("a leading ** keeps every directory in play", () => {
    expect(couldMatchInside("**/*.ts", "anything/at/all")).toBe(true);
  });

  test("the root is always worth descending", () => {
    expect(couldMatchInside("src/*.ts", "")).toBe(true);
  });
});
