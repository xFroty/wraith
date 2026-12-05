import { describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { makeTempDir } from "@wraith-ai/testing";
import { type InstructionSource, instructionDirs, loadInstructions } from "../../src/config/instructions";

/**
 * What the agent is told by the user's AGENTS.md and the project's: which
 * files, in what order, cut where, and only the user's own for a project
 * nobody trusted.
 */

function source(overrides: Partial<InstructionSource> & { files?: string[]; maxBytes?: number } = {}) {
  return {
    config: {
      instructions: { files: overrides.files ?? ["AGENTS.md"], maxBytes: overrides.maxBytes ?? 32_768 },
    },
    paths: overrides.paths ?? { userDir: "/home/dev/.wraith", checkoutRoot: "/work" },
    project: overrides.project ?? "trusted",
  } satisfies InstructionSource;
}

function reading(contents: Record<string, string>) {
  return (file: string) => Promise.resolve(contents[file] ?? null);
}

describe("instructionDirs", () => {
  test("from the checkout's root down to cwd", () => {
    expect(instructionDirs("/work", "/work/a/b")).toEqual(["/work", "/work/a", "/work/a/b"]);
    expect(instructionDirs("/work", "/work")).toEqual(["/work"]);
  });

  test("only cwd when it is outside the checkout", () => {
    expect(instructionDirs("/work", "/elsewhere/x")).toEqual(["/elsewhere/x"]);
  });
});

describe("loadInstructions", () => {
  const contents = {
    "/home/dev/.wraith/AGENTS.md": "Answer in English.",
    "/work/AGENTS.md": "Use bun.",
    "/work/pkg/AGENTS.md": "This package has no React.\n\n",
    "/work/pkg/CLAUDE.md": "never read: not a configured name",
  };

  test("the user's file, then the project's outermost first, each naming its path", async () => {
    const found = await loadInstructions(source(), { cwd: "/work/pkg", readFile: reading(contents) });
    expect(found?.files).toEqual([
      { path: "/home/dev/.wraith/AGENTS.md", scope: "user", bytes: 18, truncated: false },
      { path: "/work/AGENTS.md", scope: "project", bytes: 8, truncated: false },
      { path: "/work/pkg/AGENTS.md", scope: "project", bytes: 28, truncated: false },
    ]);
    expect(found?.text).toBe(
      [
        "The working directory is /work/pkg. The user's own file comes first, then the project's from its root down; where two disagree, the later one wins.",
        '<file path="/home/dev/.wraith/AGENTS.md">\nAnswer in English.\n</file>',
        '<file path="/work/AGENTS.md">\nUse bun.\n</file>',
        '<file path="/work/pkg/AGENTS.md">\nThis package has no React.\n</file>',
      ].join("\n\n"),
    );
  });

  test("an untrusted project gives only the user's own file", async () => {
    const found = await loadInstructions(source({ project: "untrusted" }), {
      cwd: "/work/pkg",
      readFile: reading(contents),
    });
    expect(found?.files.map((file) => file.path)).toEqual(["/home/dev/.wraith/AGENTS.md"]);
  });

  test("in each directory the first configured name that exists wins", async () => {
    const found = await loadInstructions(source({ files: ["CLAUDE.md", "AGENTS.md"] }), {
      cwd: "/work/pkg",
      readFile: reading(contents),
    });
    expect(found?.files.map((file) => file.path)).toEqual([
      "/home/dev/.wraith/AGENTS.md",
      "/work/AGENTS.md",
      "/work/pkg/CLAUDE.md",
    ]);
  });

  test("nothing found, no names or no bytes read nothing", async () => {
    const options = { cwd: "/work/pkg", readFile: reading(contents) };
    expect(await loadInstructions(source(), { cwd: "/work/pkg", readFile: reading({}) })).toBeUndefined();
    expect(await loadInstructions(source({ files: [] }), options)).toBeUndefined();
    expect(await loadInstructions(source({ maxBytes: 0 }), options)).toBeUndefined();
  });

  test("the budget covers every file together, and a cut is said to the model", async () => {
    const found = await loadInstructions(source({ maxBytes: 22 }), {
      cwd: "/work/pkg",
      readFile: reading(contents),
    });
    expect(found?.files.map((file) => file.truncated)).toEqual([false, true, true]);
    expect(found?.text).toContain('<file path="/work/AGENTS.md">\nUse\n[The rest of this file');
    expect(found?.text).toContain('<file path="/work/pkg/AGENTS.md">\n\n[The rest of this file');
  });

  test("a cut never leaves half a character", async () => {
    const found = await loadInstructions(source({ maxBytes: 3 }), {
      cwd: "/work",
      readFile: reading({ "/work/AGENTS.md": "zażółć" }),
    });
    // "za" is two bytes, "ż" two more: three bytes hold only "za".
    expect(found?.text).toContain('<file path="/work/AGENTS.md">\nza\n[The rest');
  });

  test("a byte order mark is not part of the text", async () => {
    const found = await loadInstructions(source(), {
      cwd: "/work",
      readFile: reading({ "/work/AGENTS.md": "\uFEFFUse bun." }),
    });
    expect(found?.text).toContain('<file path="/work/AGENTS.md">\nUse bun.\n');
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
