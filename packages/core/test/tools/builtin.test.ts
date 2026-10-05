import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { makeTempDir, toolContext } from "@wraith-ai/testing";
import { isAgentError } from "../../src/errors";
import { toPosix } from "../../src/paths";
import { builtinTools } from "../../src/tools/builtin";

/**
 * L3 — §5.18 on a real disk: the seven tools, and two directories outside the
 * workspace. One takes writes, one holds saved results and does not.
 */

const workspace = makeTempDir("wraith-roots-ws-");
const scratch = makeTempDir("wraith-roots-scratch-");
const results = makeTempDir("wraith-roots-results-");
afterAll(() => {
  workspace.cleanup();
  scratch.cleanup();
  results.cleanup();
});

workspace.write({ "src/a.ts": "export const a = 1;\n" });
scratch.write({ "notes/a.txt": "alpha needle\nbravo\n" });
results.write({ "bash-1.txt": "line one\nline two needle\n" });

const context = toolContext({
  cwd: workspace.path,
  roots: [
    { path: scratch.path, access: "write" },
    { path: results.path, access: "read" },
  ],
});

const hasRipgrep = ((): boolean => {
  try {
    return spawnSync("rg", ["--version"]).status === 0;
  } catch {
    return false;
  }
})();

function run(name: string, input: unknown, using = context): Promise<Record<string, unknown>> {
  const tool = builtinTools.find((candidate) => candidate.name === name);
  if (tool === undefined) throw new Error(`no built-in named ${name}`);
  return tool.execute(input, using) as Promise<Record<string, unknown>>;
}

async function refusal(name: string, input: unknown, using = context): Promise<string> {
  try {
    await run(name, input, using);
  } catch (error) {
    if (isAgentError(error)) return `${error.code}: ${error.message}`;
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("the built-in tools and the roots a host opened", () => {
  test("read_file reads a saved result by the path it was given", async () => {
    const saved = results.file("bash-1.txt");
    const output = await run("read_file", { path: saved });

    expect(output.content).toBe("1\tline one\n2\tline two needle");
    // Absolute, and with forward slashes: `../../…` would be unreadable.
    expect(output.path).toBe(toPosix(saved));
  });

  test("write_file writes scratch files, creating directories as it does inside", async () => {
    const target = scratch.file("deep/new.txt");
    const output = await run("write_file", { path: target, content: "made\n" });

    expect(readFileSync(target, "utf8")).toBe("made\n");
    expect(output.created).toBe(true);
    expect(output.path).toBe(toPosix(target));
  });

  test("write_file and edit_file refuse the read-only root, and leave it as it was", async () => {
    const saved = results.file("bash-1.txt");

    expect(await refusal("write_file", { path: saved, content: "tampered" })).toContain("read-only");
    expect(
      await refusal("edit_file", { path: saved, old_string: "line one", new_string: "tampered" }),
    ).toContain("read-only");
    expect(await refusal("write_file", { path: results.file("new.txt"), content: "x" })).toContain(
      "read-only",
    );

    expect(readFileSync(saved, "utf8")).toBe("line one\nline two needle\n");
    expect(existsSync(results.file("new.txt"))).toBe(false);
  });

  test("edit_file edits a scratch file", async () => {
    scratch.write({ "edit.txt": "before\n" });
    const output = await run("edit_file", {
      path: scratch.file("edit.txt"),
      old_string: "before",
      new_string: "after",
    });

    expect(output.replacements).toBe(1);
    expect(readFileSync(scratch.file("edit.txt"), "utf8")).toBe("after\n");
  });

  test("list_dir and glob look inside a root and name what they find in full", async () => {
    const listed = await run("list_dir", { path: scratch.path });
    const paths = (listed.entries as { path: string }[]).map((entry) => entry.path);
    expect(paths).toContain(toPosix(scratch.file("notes")));

    const globbed = await run("glob", { pattern: "**/a.txt", path: scratch.path });
    expect(globbed.files).toEqual([toPosix(scratch.file("notes/a.txt"))]);
  });

  test.skipIf(!hasRipgrep)("grep searches a saved result", async () => {
    const output = await run("grep", { pattern: "needle", path: results.path });
    const matches = output.matches as { path: string; line: number }[];

    expect(matches).toHaveLength(1);
    expect(matches[0]?.path).toBe(toPosix(results.file("bash-1.txt")));
    expect(matches[0]?.line).toBe(2);
  });

  test("bash runs in a root when asked to", async () => {
    const output = await run("bash", { command: "echo made > from-bash.txt", cwd: scratch.path });

    expect(output.exitCode).toBe(0);
    expect(readFileSync(scratch.file("from-bash.txt"), "utf8").trim()).toBe("made");
  });

  /**
   * What `pwd` printed is what the model sends next. Taken from the real shell
   * rather than written here: which spelling it prints is the shell's business.
   */
  test("the path bash prints for a root works in the file tools", async () => {
    const printed = String((await run("bash", { command: "pwd", cwd: scratch.path })).stdout).trim();
    // Git Bash mounts the Windows temp directory at `/tmp`; no rule derives that.
    const aliased = toolContext({
      cwd: workspace.path,
      roots: [{ path: scratch.path, access: "write", alias: printed }],
    });

    const output = await run("read_file", { path: `${printed}/notes/a.txt` }, aliased);
    expect(output.content).toBe("1\talpha needle\n2\tbravo");
    expect(output.path).toBe(toPosix(scratch.file("notes/a.txt")));
  });

  test("the workspace itself is reported as it always was", async () => {
    expect((await run("read_file", { path: "src/a.ts" })).path).toBe("src/a.ts");
  });

  /** Both directories sit beside the workspace in temp, so `../<name>` lands in one. */
  test("a relative path into a root is refused", async () => {
    const relative = `../${basename(scratch.path)}/notes/a.txt`;
    expect(await refusal("read_file", { path: relative })).toContain("tool/path-escape");
  });

  test("a host that opened nothing gets the refusal it always got", async () => {
    const bare = toolContext({ cwd: workspace.path });

    expect(await refusal("read_file", { path: results.file("bash-1.txt") }, bare)).toContain(
      "outside the workspace",
    );
    expect(await refusal("bash", { command: "echo no", cwd: scratch.path }, bare)).toContain(
      "outside the workspace",
    );
  });
});
