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
import { loadSystemPrompt, sessionEnvironment, trustBoundary } from "../src/prompt";
import type { SessionRoots } from "../src/roots";

/**
 * L1 — what this application adds to the prompt the core composes: the
 * directories a session owns, and the product half with its overrides. The
 * facts of the environment block itself are checked in core.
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

    const block = await sessionEnvironment(pathsFor(root), root, undefined, session);

    expect(block).toContain(`Scratch directory: ${session.scratchpad.replaceAll("\\", "/")}`);
    expect(block).not.toContain("bash prints it as");
  });

  // Unnamed, a model read a log path outside the workspace as one it may not touch.
  test("and where its background task logs are, readable without asking", async () => {
    const root = workspace();
    const session = outside("s1");

    const block = await sessionEnvironment(pathsFor(root), root, undefined, session);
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

    const bare = await sessionEnvironment(paths, root);
    const first = await sessionEnvironment(paths, root, undefined, outside("s1"));
    const second = await sessionEnvironment(paths, root, undefined, outside("s2"));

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

    const block = await sessionEnvironment(pathsFor(root), root, undefined, session);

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

  // The boundary and the block describe one checkout, from one function in core.
  test("the boundary names the branch the block names", async () => {
    const root = workspace();
    mkdirSync(join(root, ".git"), { recursive: true });
    writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/feature/x\n", "utf8");

    const boundary = await trustBoundary(pathsFor(root), root);
    const block = await sessionEnvironment(pathsFor(root), root);

    expect(boundary).toContain("a git repository on branch feature/x");
    expect(block).toContain("Git repository: yes, on branch feature/x");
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
