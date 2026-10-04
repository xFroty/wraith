import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { isAgentError } from "../src/errors";
import {
  displayPath,
  extraRootOf,
  isInsideWorkspace,
  pathOrRoot,
  resolveInWorkspace,
  toPosix,
  workspaceRelative,
  type PathScope,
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

/** §5.18 — two directories outside the workspace, one of which takes writes. */
describe("roots a host opened", () => {
  const scratch = resolve("/tmp/scratch");
  const results = resolve("/data/results");
  const scope: PathScope = {
    cwd,
    roots: [
      { path: scratch, access: "write" },
      { path: results, access: "read" },
    ],
  };

  const refusal = (run: () => unknown): string => {
    try {
      run();
    } catch (error) {
      if (isAgentError(error)) return `${error.code}: ${error.message}`;
      throw error;
    }
    throw new Error("expected a refusal");
  };

  test("an absolute path inside one resolves to itself", () => {
    const file = resolve(scratch, "notes", "a.txt");
    expect(resolveInWorkspace(scope, file)).toBe(file);
    expect(resolveInWorkspace(scope, resolve(results, "bash-1.txt"))).toBe(
      resolve(results, "bash-1.txt"),
    );
  });

  test("the workspace itself still resolves, relative or absolute", () => {
    expect(resolveInWorkspace(scope, "src/a.ts")).toBe(resolve(cwd, "src", "a.ts"));
    expect(resolveInWorkspace(scope, "src/a.ts", "write")).toBe(resolve(cwd, "src", "a.ts"));
  });

  test("writing is refused where the root is read-only, and only there", () => {
    expect(resolveInWorkspace(scope, resolve(scratch, "a.txt"), "write")).toBe(
      resolve(scratch, "a.txt"),
    );

    const refused = refusal(() => resolveInWorkspace(scope, resolve(results, "a.txt"), "write"));
    expect(refused).toContain("tool/path-escape");
    expect(refused).toContain("read-only");
  });

  /**
   * `../tmp/scratch/a.txt` lands in the scratch root from this workspace. It is
   * still an escape: only a path somebody was handed in full reaches a root.
   */
  test("a relative path never reaches a root", () => {
    expect(extraRootOf(scope, "../tmp/scratch/a.txt")).toBeUndefined();
    expect(refusal(() => resolveInWorkspace(scope, "../tmp/scratch/a.txt"))).toContain(
      "outside the workspace",
    );
  });

  test("a sibling whose name only starts like a root is not inside it", () => {
    expect(extraRootOf(scope, resolve("/tmp/scratch-other/a.txt"))).toBeUndefined();
  });

  test("anywhere else is refused exactly as before", () => {
    expect(refusal(() => resolveInWorkspace(scope, resolve("/elsewhere/a.txt")))).toContain(
      "outside the workspace",
    );
  });

  test("a bare cwd knows no roots", () => {
    expect(refusal(() => resolveInWorkspace(cwd, resolve(scratch, "a.txt")))).toContain(
      "outside the workspace",
    );
  });

  test("what a tool reports is relative inside the workspace and absolute outside", () => {
    expect(displayPath(cwd, resolve(cwd, "src", "a.ts"))).toBe("src/a.ts");

    const shown = displayPath(cwd, resolve(scratch, "notes", "a.txt"));
    expect(shown).toBe(toPosix(resolve(scratch, "notes", "a.txt")));
    // The same string goes to bash, where a backslash is an escape.
    expect(shown).not.toContain("\\");
    expect(shown).not.toContain("..");
  });
});
