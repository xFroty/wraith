import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { isAgentError } from "../src/errors";
import {
  isInsideWorkspace,
  pathOrRoot,
  resolveInWorkspace,
  workspaceRelative,
} from "../src/paths";

/**
 * L1 — every path a tool touches goes through here, so this is where the
 * workspace boundary is really enforced.
 */

const cwd = resolve("/workspace");

describe("workspaceRelative", () => {
  test("gives one posix spelling whatever it is handed", () => {
    expect(workspaceRelative(cwd, "src/a.ts")).toBe("src/a.ts");
    expect(workspaceRelative(cwd, "./src/a.ts")).toBe("src/a.ts");
    expect(workspaceRelative(cwd, resolve(cwd, "src", "a.ts"))).toBe("src/a.ts");
    expect(workspaceRelative(cwd, "src/deep/../a.ts")).toBe("src/a.ts");
  });

  test("names the root as ." , () => {
    expect(workspaceRelative(cwd, ".")).toBe(".");
  });
});

describe("an optional path argument", () => {
  test("absent, empty or blank all mean the root", () => {
    expect(pathOrRoot(undefined)).toBe(".");
    expect(pathOrRoot("")).toBe(".");
    expect(pathOrRoot("   ")).toBe(".");
  });

  test("anything else is left exactly as it came", () => {
    expect(pathOrRoot("src")).toBe("src");
    expect(pathOrRoot("./src/a.ts")).toBe("./src/a.ts");
  });
});

describe("the workspace boundary", () => {
  test("accepts anything under the root", () => {
    expect(isInsideWorkspace(cwd, "src/a.ts")).toBe(true);
    expect(isInsideWorkspace(cwd, ".")).toBe(true);
  });

  test("rejects a climb out of it", () => {
    expect(isInsideWorkspace(cwd, "../secrets.txt")).toBe(false);
    expect(isInsideWorkspace(cwd, "src/../../secrets.txt")).toBe(false);
  });

  test("rejects an absolute path elsewhere", () => {
    expect(isInsideWorkspace(cwd, resolve("/elsewhere/secrets.txt"))).toBe(false);
  });

  test("resolveInWorkspace fails with a code the UI can recognise", () => {
    try {
      resolveInWorkspace(cwd, "../secrets.txt");
      throw new Error("expected a refusal");
    } catch (error) {
      expect(isAgentError(error)).toBe(true);
      if (isAgentError(error)) expect(error.code).toBe("tool/path-escape");
    }
  });
});
