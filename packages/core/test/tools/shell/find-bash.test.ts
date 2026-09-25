import { afterEach, describe, expect, test } from "bun:test";
import { win32 } from "node:path";
import {
  bashPathFromExecPath,
  checkBash,
  findBash,
  resetFoundBash,
  type CheckBashDeps,
  type FindBashDeps,
} from "../../../src/tools/shell/find-bash";

/**
 * L1 — the fallback that only triggers on a Windows box whose PATH has no bash,
 * which is precisely why none of it is left to an integration test.
 *
 * Every dependency is injected, so the branches that matter — git missing, git
 * present but bash absent, two callers racing — are ordinary assertions.
 */

afterEach(() => resetFoundBash());

describe("deriving the path from git", () => {
  test("three levels up from the exec path, then bin/bash.exe", () => {
    const derived = bashPathFromExecPath("C:/Program Files/Git/mingw64/libexec/git-core");
    expect(win32.normalize(derived)).toBe(win32.normalize("C:/Program Files/Git/bin/bash.exe"));
  });

  /** The case that started this: Git installed somewhere no list would guess. */
  test("works for an installation on another drive", () => {
    const derived = bashPathFromExecPath("H:/Narzedzia/Git/mingw64/libexec/git-core");
    expect(win32.normalize(derived)).toBe(win32.normalize("H:/Narzedzia/Git/bin/bash.exe"));
  });

  test("tolerates the trailing newline git actually prints", () => {
    const derived = bashPathFromExecPath("C:/Git/mingw64/libexec/git-core\n");
    expect(derived).not.toContain("\n");
    expect(win32.normalize(derived)).toBe(win32.normalize("C:/Git/bin/bash.exe"));
  });
});

function deps(over: Partial<FindBashDeps> = {}): FindBashDeps & { calls: number } {
  const state = {
    calls: 0,
    execPath: async () => {
      state.calls += 1;
      return "C:/Git/mingw64/libexec/git-core";
    },
    exists: async () => true,
    ...over,
  };
  return state;
}

describe("findBash", () => {
  test("returns the derived path when git knows and the file is there", async () => {
    expect(await findBash(deps())).toContain("bash.exe");
  });

  test("returns null when there is no git either", async () => {
    expect(await findBash(deps({ execPath: async () => null }))).toBeNull();
  });

  /** Git present but no bash beside it: a partial or unusual install. */
  test("returns null when the derived path does not exist", async () => {
    expect(await findBash(deps({ exists: async () => false }))).toBeNull();
  });

  test("asks git once, however many tool calls are in flight", async () => {
    const shared = deps();
    const [first, second] = await Promise.all([findBash(shared), findBash(shared)]);

    expect(first).toBe(second as string);
    expect(shared.calls).toBe(1);
  });

  test("a negative answer is cached too, so a missing git is not re-asked", async () => {
    let asked = 0;
    const shared: FindBashDeps = {
      execPath: async () => {
        asked += 1;
        return null;
      },
      exists: async () => true,
    };

    expect(await findBash(shared)).toBeNull();
    expect(await findBash(shared)).toBeNull();
    expect(asked).toBe(1);
  });
});

const GIT_BASH = "C:/Git/bin/bash.exe";

/** `working` is what `--version` succeeds on; `found` is git's answer. */
function check(platform: NodeJS.Platform, working: string[], found: string | null = GIT_BASH) {
  const state = { asked: 0 };
  const deps: CheckBashDeps = {
    platform,
    probe: async (path) => working.includes(path),
    find: async () => {
      state.asked += 1;
      return found;
    },
  };
  return { deps, state };
}

/** `doctor` has to describe the lookup the tool performs, not a second one. */
describe("checkBash", () => {
  test("on Windows reports git's bash even when PATH has one", async () => {
    const { deps } = check("win32", ["bash", GIT_BASH]);
    expect(await checkBash(undefined, deps)).toEqual({ mode: "git", path: GIT_BASH });
  });

  test("on Windows without git falls through to PATH", async () => {
    const { deps } = check("win32", ["bash"], null);
    expect(await checkBash(undefined, deps)).toEqual({ mode: "path", path: "bash" });
  });

  test("elsewhere git is not asked", async () => {
    const { deps, state } = check("linux", ["bash"]);
    expect(await checkBash(undefined, deps)).toEqual({ mode: "path", path: "bash" });
    expect(state.asked).toBe(0);
  });

  test("missing lists what was tried, in the order it was tried", async () => {
    const { deps } = check("win32", []);
    expect(await checkBash(undefined, deps)).toEqual({
      mode: "missing",
      tried: ["git --exec-path", "bash (PATH)"],
    });
  });
});
