import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveAppPaths, TOOL_POLICY_GUIDANCE } from "@wraith-ai/core";
import { environmentBlock, loadSystemPrompt, trustBoundary } from "../src/prompt";
import type { SessionRoots } from "../src/roots";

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
  dir = mkdtempSync(join(tmpdir(), "wraith-prompt-"));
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

describe("the environment block", () => {
  test("states the things the agent would otherwise go looking for", async () => {
    const root = workspace();
    mkdirSync(join(root, "packages"), { recursive: true });
    writeFileSync(join(root, "package.json"), "{}", "utf8");

    const block = await environmentBlock(pathsFor(root), root);

    expect(block).toContain(root);
    expect(block).toContain(process.platform);
    expect(block).toContain("bash");
    expect(block).toContain("packages/");
    expect(block).toContain("package.json");
  });

  test("names the branch when there is a repository, and says no when there is not", async () => {
    const root = workspace();
    expect(await environmentBlock(pathsFor(root), root)).toContain("Git repository: no");

    mkdirSync(join(root, ".git"), { recursive: true });
    writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/feature/x\n", "utf8");

    expect(await environmentBlock(pathsFor(root), root)).toContain("branch feature/x");
  });

  test("a detached head is reported as such rather than as no repository", async () => {
    const root = workspace();
    mkdirSync(join(root, ".git"), { recursive: true });
    writeFileSync(join(root, ".git", "HEAD"), "9c1f2b3d4e5f\n", "utf8");

    expect(await environmentBlock(pathsFor(root), root)).toContain("(detached)");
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

    const block = await environmentBlock(pathsFor(root, linked), linked);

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

    expect(await environmentBlock(pathsFor(root, sub), sub)).toContain("branch main");
  });

  test("hides the directories that would crowd out everything else", async () => {
    const root = workspace();
    mkdirSync(join(root, "node_modules"), { recursive: true });
    mkdirSync(join(root, "src"), { recursive: true });

    const block = await environmentBlock(pathsFor(root), root);
    expect(block).toContain("src/");
    expect(block).not.toContain("node_modules");
  });
});

/** The two directories outside the workspace that are still ours. */
describe("what the session owns outside the workspace", () => {
  const outside = (session: string, alias?: string): SessionRoots => {
    const scratchpad = join(tmpdir(), "wraith", "project", session, "scratchpad");
    const resultsDir = join(tmpdir(), "home", "sessions", session, "tool-results");
    return {
      roots: [
        { path: scratchpad, access: "write", ...(alias === undefined ? {} : { alias }) },
        { path: resultsDir, access: "read" },
      ],
      scratchpad,
      tasksDir: join(tmpdir(), "wraith", "project", session, "tasks"),
      resultsDir,
    };
  };

  test("the model is told where its scratch directory is, with slashes bash can take", async () => {
    const root = workspace();
    const session = outside("s1");

    const block = await environmentBlock(pathsFor(root), root, undefined, session);

    expect(block).toContain(`Scratch directory: ${session.scratchpad.replaceAll("\\", "/")}`);
    expect(block).not.toContain("bash prints it as");
  });

  // Unnamed, a model read a log path outside the workspace as one it may not touch.
  test("and where its background task logs are, readable without asking", async () => {
    const root = workspace();
    const session = outside("s1");

    const block = await environmentBlock(pathsFor(root), root, undefined, session);
    const boundary = await trustBoundary(pathsFor(root), root, session);

    expect(block).toContain(`Background task logs: ${session.tasksDir.replaceAll("\\", "/")}`);
    expect(block).toContain("read_file or grep, without asking");
    expect(boundary.split("Outside it:")[0]).toContain(session.tasksDir.replaceAll("\\", "/"));
  });

  /**
   * The path names the session, so it is the one line that differs between two
   * sessions of a project. Anywhere but last, it would cut the prefix a
   * provider can reuse from one session to the next.
   */
  test("that is the last thing in the block, and all that differs between sessions", async () => {
    const root = workspace();
    const paths = pathsFor(root);

    const bare = await environmentBlock(paths, root);
    const first = await environmentBlock(paths, root, undefined, outside("s1"));
    const second = await environmentBlock(paths, root, undefined, outside("s2"));

    expect(first.startsWith(bare)).toBe(true);
    expect(second.startsWith(bare)).toBe(true);
    expect(first).not.toBe(second);
  });

  /**
   * Named, the alias got used where nothing translates it: a model wrote it
   * into `python -c`, and python read `/tmp` as a folder at the drive root.
   */
  test("the name bash prints is kept from the agent, even when the root has one", async () => {
    const root = workspace();
    // Not `/tmp/…`: on Linux that is the real path itself, and the two cannot be told apart.
    const alias = "/c/Users/me/AppData/Local/Temp/wraith/project/s1/scratchpad";
    const session = outside("s1", alias);

    const block = await environmentBlock(pathsFor(root), root, undefined, session);

    expect(block).toContain(`Scratch directory: ${session.scratchpad.replaceAll("\\", "/")}`);
    expect(block).not.toContain(alias);
  });

  /**
   * Unnamed, both would be "every other directory" to the classifier, and a
   * command writing to the scratch directory would read as leaving the boundary.
   */
  test("the classifier is told both are inside the boundary", async () => {
    const root = workspace();
    const session = outside("s1", "/tmp/wraith/project/s1/scratchpad");

    const boundary = await trustBoundary(pathsFor(root), root, session);
    const [inside] = boundary.split("Outside it:");

    expect(inside).toContain(session.scratchpad.replaceAll("\\", "/"));
    expect(inside).toContain("/tmp/wraith/project/s1/scratchpad in bash");
    expect(inside).toContain((session.resultsDir ?? "").replaceAll("\\", "/"));
  });

  test("with no session there is nothing to add to the boundary", async () => {
    const root = workspace();
    const boundary = await trustBoundary(pathsFor(root), root);

    expect(boundary).not.toContain("scratch");
    expect(boundary).toContain("Outside it: every other directory");
  });
});

describe("the assembled prompt", () => {
  test("always carries the fragment the permission model depends on", async () => {
    const root = workspace();
    const prompt = await loadSystemPrompt(pathsFor(root), root);

    expect(prompt).toContain(TOOL_POLICY_GUIDANCE.slice(0, 40));
    expect(prompt).toContain("## Environment");
  });

  /**
   * An override changes the personality, not the contract: the tool guidance
   * and the environment are appended either way, or replacing the prompt would
   * quietly remove the rule that stops a denied call being retried.
   */
  test("a project override replaces the product half and keeps the rest", async () => {
    const root = workspace();
    mkdirSync(join(root, ".wraith"), { recursive: true });
    writeFileSync(join(root, ".wraith", "prompt.md"), "You are a haiku bot.", "utf8");

    const prompt = await loadSystemPrompt(pathsFor(root), root);

    expect(prompt).toContain("You are a haiku bot.");
    expect(prompt).not.toContain("You are Wraith");
    expect(prompt).toContain(TOOL_POLICY_GUIDANCE.slice(0, 40));
    expect(prompt).toContain("## Environment");
  });
});
