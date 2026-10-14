import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, statSync, symlinkSync, utimesSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { configSchema, resolveAppPaths } from "@wraith-ai/core";
import { makeTempDir, type TempDir } from "@wraith-ai/testing";
import {
  dropEmptyScratchpad,
  scratchHome,
  sessionRoots,
  sweepScratch,
  touchScratchpad,
} from "../src/roots";

/**
 * L1/L3 — the scratch directory a session gets in temp, when it comes to
 * exist, and when it goes away again.
 *
 * Every test names its own temp directory. The real one is the developer's, and
 * the sweep deletes things.
 */

const open: TempDir[] = [];
afterEach(() => {
  for (const dir of open.splice(0)) dir.cleanup();
});

function tempDir(): TempDir {
  const dir = makeTempDir("wraith-roots-");
  open.push(dir);
  return dir;
}

const SESSION = "20261005-101500-abc123";
const DAY_MS = 24 * 60 * 60 * 1000;

function fixture(config: Record<string, unknown> = {}) {
  const dir = tempDir();
  const paths = resolveAppPaths({
    cwd: dir.file("project"),
    home: dir.file("home"),
    platform: process.platform,
    env: {},
  });
  return { dir, paths, config: configSchema.parse(config), temp: dir.file("temp") };
}

describe("what a session may use outside the workspace", () => {
  test("scratch space in temp that takes writes; task logs and saved results that do not", () => {
    const { paths, config, temp } = fixture();
    const { roots, scratchpad, tasksDir, resultsDir } = sessionRoots(config, paths, SESSION, temp);

    expect(scratchpad).toBe(
      join(temp, "wraith", basename(paths.projectDataDir), SESSION, "scratchpad"),
    );
    // A live log is as throwaway as its process, so it lies beside the scratchpad.
    expect(tasksDir).toBe(join(dirname(scratchpad), "tasks"));
    expect(resultsDir).toBe(join(paths.projectSessionsDir, SESSION, "tool-results"));
    expect(roots.map(({ path, access }) => ({ path, access }))).toEqual([
      { path: scratchpad, access: "write" },
      { path: tasksDir, access: "read" },
      { path: resultsDir ?? "", access: "read" },
    ]);
  });

  test("a store with no directory still gets what lives in temp, and only that", () => {
    const { paths, config, temp } = fixture({ session: { store: "memory" } });
    const { roots, scratchpad, tasksDir, resultsDir } = sessionRoots(config, paths, SESSION, temp);

    expect(resultsDir).toBeUndefined();
    expect(roots.map((root) => root.path)).toEqual([scratchpad, tasksDir]);
  });

  test("every session gets its own", () => {
    const { paths, config, temp } = fixture();
    const other = sessionRoots(config, paths, "20261005-101501-zzz999", temp).scratchpad;

    expect(other).not.toBe(sessionRoots(config, paths, SESSION, temp).scratchpad);
    expect(dirname(dirname(other))).toBe(join(scratchHome(temp), basename(paths.projectDataDir)));
  });

  test("an id that could climb the tree is refused before it becomes a path", () => {
    const { paths, config, temp } = fixture();
    expect(() => sessionRoots(config, paths, "../elsewhere", temp)).toThrow();
  });

  /**
   * Git Bash mounts the temp directory at `/tmp`, so `pwd` in the scratch
   * directory prints no drive at all — and that is the spelling the model sends
   * back. Elsewhere the shell prints the path as it is, and there is no alias.
   */
  test("a root in temp carries the name bash gives it, on Windows only", () => {
    const { paths, config, temp } = fixture();
    const [scratch, tasks, results] = sessionRoots(config, paths, SESSION, temp).roots;

    expect(scratch?.alias).toBe(
      process.platform === "win32"
        ? `/tmp/wraith/${basename(paths.projectDataDir)}/${SESSION}/scratchpad`
        : undefined,
    );
    // The path of a task's log comes back from bash in the same spelling.
    expect(tasks?.alias).toBe(
      process.platform === "win32"
        ? `/tmp/wraith/${basename(paths.projectDataDir)}/${SESSION}/tasks`
        : undefined,
    );
    // Not in this temp directory, so a drive letter is all bash would print.
    expect(results?.alias).toBeUndefined();
  });
});

describe("the scratch directory on disk", () => {
  test("is made when a tool is about to run, and marks its session as used", () => {
    const scratchpad = tempDir().file("wraith/project/session/scratchpad");
    const when = new Date("2026-10-01T12:00:00Z");

    touchScratchpad(scratchpad, when);

    expect(existsSync(scratchpad)).toBe(true);
    expect(statSync(dirname(scratchpad)).mtimeMs).toBe(when.getTime());
  });

  test("keeps what is in it when asked for again", () => {
    const dir = tempDir();
    const scratchpad = dir.file("wraith/project/session/scratchpad");

    touchScratchpad(scratchpad);
    dir.write({ "wraith/project/session/scratchpad/note.txt": "kept" });
    touchScratchpad(scratchpad);

    expect(existsSync(join(scratchpad, "note.txt"))).toBe(true);
  });

  test("is taken away again when nothing was put in it", () => {
    const dir = tempDir();
    const scratchpad = dir.file("wraith/project/session/scratchpad");

    touchScratchpad(scratchpad);
    dropEmptyScratchpad(scratchpad);

    // All the way up to the project: a thousand scripted runs leave no trace.
    expect(existsSync(dir.file("wraith/project"))).toBe(false);
    expect(existsSync(dir.file("wraith"))).toBe(true);
  });

  test("stays when anything is in it", () => {
    const dir = tempDir();
    const scratchpad = dir.file("wraith/project/session/scratchpad");

    touchScratchpad(scratchpad);
    dir.write({ "wraith/project/session/scratchpad/clone/README.md": "kept" });
    dropEmptyScratchpad(scratchpad);

    expect(existsSync(join(scratchpad, "clone", "README.md"))).toBe(true);
  });

  test("another session's survives an empty one being taken away", () => {
    const dir = tempDir();
    const scratchpad = dir.file("wraith/project/session/scratchpad");
    const neighbour = dir.file("wraith/project/other/scratchpad");

    touchScratchpad(scratchpad);
    touchScratchpad(neighbour);
    dropEmptyScratchpad(scratchpad);

    expect(existsSync(dir.file("wraith/project/session"))).toBe(false);
    expect(existsSync(neighbour)).toBe(true);
  });

  test("a place that cannot be made is not an error", () => {
    const dir = tempDir();
    dir.write({ "in-the-way": "a file" });

    expect(() => touchScratchpad(dir.file("in-the-way/session/scratchpad"))).not.toThrow();
    expect(() => dropEmptyScratchpad(dir.file("never/made/scratchpad"))).not.toThrow();
  });
});

describe("the sweep", () => {
  const now = Date.parse("2026-10-05T12:00:00Z");

  /** A session directory last used `days` ago; set after filling it, which moves the time. */
  function session(dir: TempDir, relative: string, days: number): string {
    const path = dir.file(relative);
    mkdirSync(join(path, "scratchpad", "clone"), { recursive: true });
    dir.write({ [`${relative}/scratchpad/clone/README.md`]: "x" });
    const used = new Date(now - days * DAY_MS);
    utimesSync(path, used, used);
    return path;
  }

  test("removes what no session has used for a week, and nothing newer", async () => {
    const dir = tempDir();
    const stale = session(dir, "wraith/project/stale", 8);
    const recent = session(dir, "wraith/project/recent", 6);

    await sweepScratch(dir.file("wraith"), now);

    expect(existsSync(stale)).toBe(false);
    expect(existsSync(join(recent, "scratchpad", "clone", "README.md"))).toBe(true);
  });

  test("a project left with no sessions goes too, one with any stays", async () => {
    const dir = tempDir();
    session(dir, "wraith/gone/stale", 30);
    session(dir, "wraith/kept/stale", 30);
    session(dir, "wraith/kept/recent", 1);

    await sweepScratch(dir.file("wraith"), now);

    expect(existsSync(dir.file("wraith/gone"))).toBe(false);
    expect(existsSync(dir.file("wraith/kept/recent"))).toBe(true);
    expect(existsSync(dir.file("wraith/kept/stale"))).toBe(false);
  });

  /**
   * A model that ran `bun install` in its scratch directory leaves links there,
   * some of them pointing out of it. Deleting must stop at the link.
   */
  test("does not follow a link out of the directory it is deleting", async () => {
    const dir = tempDir();
    dir.write({ "outside/keep.txt": "must survive" });
    const stale = session(dir, "wraith/project/stale", 0);
    symlinkSync(dir.file("outside"), join(stale, "scratchpad", "link-out"), "junction");
    const used = new Date(now - 9 * DAY_MS);
    utimesSync(stale, used, used);

    await sweepScratch(dir.file("wraith"), now);

    expect(existsSync(stale)).toBe(false);
    expect(existsSync(dir.file("outside/keep.txt"))).toBe(true);
  });

  test("a link standing where a session would is left alone", async () => {
    const dir = tempDir();
    dir.write({ "outside/keep.txt": "must survive" });
    mkdirSync(dir.file("wraith/project"), { recursive: true });
    symlinkSync(dir.file("outside"), dir.file("wraith/project/linked"), "junction");

    await sweepScratch(dir.file("wraith"), now + 365 * DAY_MS);

    expect(existsSync(dir.file("outside/keep.txt"))).toBe(true);
  });

  test("no scratch space at all is nothing to do", async () => {
    await sweepScratch(tempDir().file("never-made"), now);
  });
});
