import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeCheckout, environmentBlock } from "../../src/config/environment";
import { resolveAppPaths } from "../../src/config/paths";

/**
 * L1 — what the model is told before it does anything.
 *
 * Every line of the environment block replaces at least one round trip. The
 * session that motivated it had the agent run `find … | wc -l`, then cmd
 * syntax, then PowerShell, purely because nothing said which platform it was on.
 */

let dir: string | undefined;
afterEach(() => {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function workspace(): string {
  dir = mkdtempSync(join(tmpdir(), "wraith-environment-"));
  return dir;
}

/**
 * The real disk, but only inside the fixture: the walk up to a `.git` must not
 * go on into whatever the developer keeps above the temp directory.
 */
const pathsFor = (root: string, cwd = root) =>
  resolveAppPaths({
    cwd,
    home: join(root, "home"),
    platform: process.platform,
    env: {},
    entryKind: (path) => {
      if (!path.startsWith(root)) return undefined;
      try {
        const stat = statSync(path);
        return stat.isDirectory() ? "directory" : "file";
      } catch {
        return undefined;
      }
    },
    readFile: (path) => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return null;
      }
    },
    hasProjectDir: (directory) => directory.startsWith(root) && existsSync(join(directory, ".wraith")),
  });

const blockFor = (root: string, cwd = root) => environmentBlock({ cwd, paths: pathsFor(root, cwd) });

describe("the environment block", () => {
  test("states the things the agent would otherwise go looking for", async () => {
    const root = workspace();
    mkdirSync(join(root, "packages"), { recursive: true });
    writeFileSync(join(root, "package.json"), "{}", "utf8");

    const block = await blockFor(root);

    expect(block).toContain(root);
    expect(block).toContain(process.platform);
    expect(block).toContain("bash");
    expect(block).toContain("packages/");
    expect(block).toContain("package.json");
  });

  test("names the branch when there is a repository, and says no when there is not", async () => {
    const root = workspace();
    expect(await blockFor(root)).toContain("Git repository: no");

    mkdirSync(join(root, ".git"), { recursive: true });
    writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/feature/x\n", "utf8");

    expect(await blockFor(root)).toContain("branch feature/x");
  });

  test("a detached head is reported as such rather than as no repository", async () => {
    const root = workspace();
    mkdirSync(join(root, ".git"), { recursive: true });
    writeFileSync(join(root, ".git", "HEAD"), "9c1f2b3d4e5f\n", "utf8");

    expect(await blockFor(root)).toContain("(detached)");
  });

  /**
   * Found by running the CLI in a worktree: `.git` there is a file, so
   * reading `<root>/.git/HEAD` said "no repository" — and nested inside the
   * main checkout it found that checkout's HEAD and named somebody else's branch.
   */
  test("in a linked worktree it names that worktree's branch and whose worktree it is", async () => {
    const root = workspace();
    const main = join(root, "project");
    const linked = join(main, ".claude", "worktrees", "fix");
    const admin = join(main, ".git", "worktrees", "fix");
    mkdirSync(admin, { recursive: true });
    mkdirSync(linked, { recursive: true });
    writeFileSync(join(main, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");
    // As git writes them on every platform: forward slashes, absolute.
    writeFileSync(join(linked, ".git"), `gitdir: ${admin.replaceAll("\\", "/")}\n`, "utf8");
    writeFileSync(join(admin, "commondir"), "../..\n", "utf8");
    writeFileSync(join(admin, "gitdir"), `${join(linked, ".git").replaceAll("\\", "/")}\n`, "utf8");
    writeFileSync(join(admin, "HEAD"), "ref: refs/heads/fix\n", "utf8");

    const block = await blockFor(root, linked);

    expect(block).toContain("on branch fix");
    expect(block).not.toContain("on branch main");
    expect(block).toContain(`in a worktree of ${main}`);
    expect(block).toContain(`Project root: ${linked}`);
  });

  test("from a subdirectory it still finds the repository", async () => {
    const root = workspace();
    const sub = join(root, "packages", "core");
    mkdirSync(sub, { recursive: true });
    mkdirSync(join(root, ".git"), { recursive: true });
    writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");

    expect(await blockFor(root, sub)).toContain("branch main");
  });

  test("hides the directories that would crowd out everything else, the application's own included", async () => {
    const root = workspace();
    mkdirSync(join(root, "node_modules"), { recursive: true });
    mkdirSync(join(root, ".wraith"), { recursive: true });
    mkdirSync(join(root, "src"), { recursive: true });

    const block = await blockFor(root);
    const listing = block.split("\n").find((line) => line.startsWith("Top level"));

    expect(listing).toContain("src/");
    expect(listing).not.toContain("node_modules");
    expect(listing).not.toContain(".wraith");
  });

  test("the model is stated only when the host names one", async () => {
    const root = workspace();
    const paths = pathsFor(root);

    expect(await environmentBlock({ cwd: root, paths })).not.toContain("Model:");
    expect(await environmentBlock({ cwd: root, paths, model: "m-1" })).toContain("Model: m-1");
  });

  /**
   * What names the session is the one part that differs between two sessions of
   * a project. Anywhere but last, it would cut the prefix a provider can reuse
   * from one session to the next.
   */
  test("the session's lines come last, and are all that differs between sessions", async () => {
    const root = workspace();
    const paths = pathsFor(root);

    const bare = await environmentBlock({ cwd: root, paths });
    const first = await environmentBlock({ cwd: root, paths, session: ["Scratch directory: /tmp/s1"] });
    const second = await environmentBlock({ cwd: root, paths, session: ["Scratch directory: /tmp/s2"] });

    expect(first.startsWith(bare)).toBe(true);
    expect(second.startsWith(bare)).toBe(true);
    expect(first.endsWith("Scratch directory: /tmp/s1")).toBe(true);
    expect(first).not.toBe(second);
  });
});

describe("describing the checkout", () => {
  test("outside a repository there is nothing to describe", async () => {
    const root = workspace();
    expect(await describeCheckout(pathsFor(root))).toBeUndefined();
  });

  test("inside one it names the branch", async () => {
    const root = workspace();
    mkdirSync(join(root, ".git"), { recursive: true });
    writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n", "utf8");

    expect(await describeCheckout(pathsFor(root))).toBe("on branch main");
  });
});
