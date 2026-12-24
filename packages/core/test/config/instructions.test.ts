import { describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { makeTempDir } from "@wraith-ai/testing";
import { PROJECT_DIR_NAME } from "../../src/app";
import { type InstructionSource, instructionDirs, loadInstructions } from "../../src/config/instructions";

/**
 * What the agent is told by the user's AGENTS.md and the project's: which
 * files, in what order, cut where, and only the user's own for a project
 * nobody trusted.
 */

const userDir = resolve("/home/dev", PROJECT_DIR_NAME);
const checkoutRoot = resolve("/work");

function source(overrides: Partial<InstructionSource> & { files?: string[]; maxBytes?: number } = {}) {
  return {
    config: {
      instructions: { files: overrides.files ?? ["AGENTS.md"], maxBytes: overrides.maxBytes ?? 32_768 },
    },
    paths: overrides.paths ?? { userDir, checkoutRoot },
    project: overrides.project ?? "trusted",
  } satisfies InstructionSource;
}

function reading(contents: Record<string, string>) {
  return (file: string) => Promise.resolve(contents[file] ?? null);
}

describe("instructionDirs", () => {
  test("from the checkout's root down to cwd", () => {
    const cwd = join(checkoutRoot, "a", "b");
    expect(instructionDirs(checkoutRoot, cwd)).toEqual([checkoutRoot, join(checkoutRoot, "a"), cwd]);
    expect(instructionDirs(checkoutRoot, checkoutRoot)).toEqual([checkoutRoot]);
  });

  test("only cwd when it is outside the checkout", () => {
    const cwd = resolve("/elsewhere/x");
    expect(instructionDirs(checkoutRoot, cwd)).toEqual([cwd]);
  });
});

describe("loadInstructions", () => {
  const cwd = join(checkoutRoot, "pkg");
  const userFile = join(userDir, "AGENTS.md");
  const rootFile = join(checkoutRoot, "AGENTS.md");
  const packageFile = join(cwd, "AGENTS.md");
  const alternateFile = join(cwd, "CLAUDE.md");
  const contents = {
    [userFile]: "Answer in English.",
    [rootFile]: "Use bun.",
    [packageFile]: "This package has no React.\n\n",
    [alternateFile]: "Use the alternate instructions.",
  };
  const options = { cwd, readFile: reading(contents) };

  test("the user's file, then the project's outermost first, each naming its path", async () => {
    const found = await loadInstructions(source(), options);
    expect(found?.files).toEqual([
      { path: userFile, scope: "user", bytes: 18, truncated: false },
      { path: rootFile, scope: "project", bytes: 8, truncated: false },
      { path: packageFile, scope: "project", bytes: 28, truncated: false },
    ]);
    expect(found?.text).toBe(
      [
        `The working directory is ${cwd}. The user's own file comes first, then the project's from its root down; where two disagree, the later one wins.`,
        `<file path="${userFile}">\nAnswer in English.\n</file>`,
        `<file path="${rootFile}">\nUse bun.\n</file>`,
        `<file path="${packageFile}">\nThis package has no React.\n</file>`,
      ].join("\n\n"),
    );
  });

  test("an untrusted project gives only the user's own file", async () => {
    const found = await loadInstructions(source({ project: "untrusted" }), options);
    expect(found?.files.map((file) => file.path)).toEqual([userFile]);
  });

  test("in each directory the first configured name that exists wins", async () => {
    const found = await loadInstructions(source({ files: ["CLAUDE.md", "AGENTS.md"] }), options);
    expect(found?.files.map((file) => file.path)).toEqual([userFile, rootFile, alternateFile]);
  });

  test("nothing found, no names or no bytes read nothing", async () => {
    expect(await loadInstructions(source(), { cwd, readFile: reading({}) })).toBeUndefined();
    expect(await loadInstructions(source({ files: [] }), options)).toBeUndefined();
    expect(await loadInstructions(source({ maxBytes: 0 }), options)).toBeUndefined();
  });

  test("the budget covers every file together, and a cut is said to the model", async () => {
    const found = await loadInstructions(source({ maxBytes: 22 }), options);
    expect(found?.files.map((file) => file.truncated)).toEqual([false, true, true]);
    expect(found?.text).toContain(`<file path="${rootFile}">\nUse\n[The rest of this file`);
    expect(found?.text).toContain(`<file path="${packageFile}">\n\n[The rest of this file`);
  });

  test("a cut never leaves half a character", async () => {
    const found = await loadInstructions(source({ maxBytes: 3 }), {
      cwd: checkoutRoot,
      readFile: reading({ [rootFile]: "zażółć" }),
    });
    // "za" is two bytes, "ż" two more: three bytes hold only "za".
    expect(found?.text).toContain(`<file path="${rootFile}">\nza\n[The rest`);
  });

  test("a byte order mark is not part of the text", async () => {
    const found = await loadInstructions(source(), {
      cwd: checkoutRoot,
      readFile: reading({ [rootFile]: "\uFEFFUse bun." }),
    });
    expect(found?.text).toContain(`<file path="${rootFile}">\nUse bun.\n`);
  });

  test("reads the real disk, and a directory named like the file is not one", async () => {
    const dir = makeTempDir("wraith-instructions-");
    try {
      dir.write({ "work/AGENTS.md": "Use bun." });
      await mkdir(dir.file("work/sub/AGENTS.md"), { recursive: true });
      await mkdir(dir.file("home"), { recursive: true });
      const found = await loadInstructions(
        source({ paths: { userDir: dir.file("home"), checkoutRoot: dir.file("work") } }),
        { cwd: dir.file("work/sub") },
      );
      expect(found?.files.map((file) => file.path)).toEqual([dir.file("work/AGENTS.md")]);
    } finally {
      dir.cleanup();
    }
  });
});
