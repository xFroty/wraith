import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { type TempDir, makeTempDir } from "@wraith-ai/testing";
import { formatBytes, openSpill } from "../../src/tools/spill";

/** L3 — §5.18: where the part of a result that does not fit goes, on a real disk. */

let tmp: TempDir | undefined;
afterEach(() => {
  tmp?.cleanup();
  tmp = undefined;
});

function resultsDir(): string {
  tmp = makeTempDir("wraith-spill-");
  // Not created yet: the first write has to make it.
  return tmp.file("session-1/tool-results");
}

describe("openSpill", () => {
  test("a host with nowhere to keep results gets nothing to write to", () => {
    expect(openSpill({}, "bash")).toBeUndefined();
  });

  test("keeps what it is given, in order, strings and bytes alike", () => {
    const dir = resultsDir();
    const spill = openSpill({ resultsDir: dir }, "bash", { newName: () => "one" });

    spill?.write("first\n");
    spill?.write(Buffer.from("second\n", "utf8"));
    const saved = spill?.close();

    expect(saved?.bytes).toBe(13);
    expect(saved?.capped).toBe(false);
    expect(readFileSync(saved?.path ?? "", "utf8")).toBe("first\nsecond\n");
  });

  /** The same string is handed to `read_file` and to bash, where `\` is an escape. */
  test("names the file in full, with forward slashes", () => {
    const spill = openSpill({ resultsDir: resultsDir() }, "bash", { newName: () => "one" });
    spill?.write("x");
    const path = spill?.close()?.path ?? "";

    expect(isAbsolute(path)).toBe(true);
    expect(path).not.toContain("\\");
    expect(path.endsWith("/session-1/tool-results/bash-one.txt")).toBe(true);
  });

  /** A command that fit must not leave an empty file, or a directory, behind. */
  test("nothing written means nothing on disk", () => {
    const dir = resultsDir();
    const spill = openSpill({ resultsDir: dir }, "bash");

    spill?.write("");
    expect(spill?.close()).toBeUndefined();
    expect(existsSync(dir)).toBe(false);
  });

  test("stops at the limit and says the file itself is cut", () => {
    const dir = resultsDir();
    const spill = openSpill({ resultsDir: dir }, "bash", { limitBytes: 10 });

    spill?.write("12345678");
    spill?.write("90abcdef");
    spill?.write("never written");
    const saved = spill?.close();

    expect(saved?.capped).toBe(true);
    expect(saved?.bytes).toBe(10);
    expect(statSync(saved?.path ?? "").size).toBe(10);
    expect(readFileSync(saved?.path ?? "", "utf8")).toBe("1234567890");
  });

  test("two results of one tool never share a file", () => {
    const dir = resultsDir();
    for (const text of ["a", "b"]) {
      const spill = openSpill({ resultsDir: dir }, "bash");
      spill?.write(text);
      spill?.close();
    }
    expect(readdirSync(dir)).toHaveLength(2);
  });

  /** Tool names can come from an MCP server; a file name cannot be whatever they say. */
  test("a tool name cannot steer the path", () => {
    const dir = resultsDir();
    const spill = openSpill({ resultsDir: dir }, "../../evil/tool", { newName: () => "one" });
    spill?.write("x");
    const path = spill?.close()?.path ?? "";

    expect(path.endsWith("/tool-results/_evil_tool-one.txt")).toBe(true);
    expect(readdirSync(dir)).toEqual(["_evil_tool-one.txt"]);
  });

  /** A full disk or a missing permission costs the saved copy, never the call. */
  test("a directory that cannot be made fails quietly", () => {
    tmp = makeTempDir("wraith-spill-");
    tmp.write({ blocker: "a file where a directory should go" });
    const spill = openSpill({ resultsDir: tmp.file("blocker/tool-results") }, "bash");

    expect(() => spill?.write("x")).not.toThrow();
    expect(spill?.close()).toBeUndefined();
  });
});

describe("formatBytes", () => {
  test("reads the way a sentence needs it", () => {
    expect(formatBytes(900)).toBe("900 B");
    expect(formatBytes(64 * 1024)).toBe("64 KB");
    expect(formatBytes(1_288_895)).toBe("1.2 MB");
  });
});
