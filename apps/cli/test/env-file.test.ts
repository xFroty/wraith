import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dotenvDeclares, dotenvPath } from "../src/env-file";

/**
 * The rule this file has to keep is narrow: recognise the name, never read the
 * value. A false positive is a warning nobody can act on; a false negative is
 * a key sitting in the workspace with nothing saying so.
 */

function withEnvFile(contents: string | null): string {
  const root = mkdtempSync(join(tmpdir(), "wraith-dotenv-"));
  if (contents !== null) writeFileSync(join(root, ".env"), contents, "utf8");
  return root;
}

describe("dotenvDeclares", () => {
  test("finds a plain declaration", () => {
    const root = withEnvFile("OPENROUTER_API_KEY=sk-secret\n");
    expect(dotenvDeclares(root, "OPENROUTER_API_KEY")).toBe(true);
    rmSync(root, { recursive: true, force: true });
  });

  test("finds one written with export, and one that is indented", () => {
    const root = withEnvFile("export OPENROUTER_API_KEY=sk-secret\n  OTHER_KEY = x\n");
    expect(dotenvDeclares(root, "OPENROUTER_API_KEY")).toBe(true);
    expect(dotenvDeclares(root, "OTHER_KEY")).toBe(true);
    rmSync(root, { recursive: true, force: true });
  });

  test("is not fooled by the name appearing inside a value or a comment", () => {
    const root = withEnvFile("# remember to set OPENROUTER_API_KEY=\nNOTE=see OPENROUTER_API_KEY=x\n");
    expect(dotenvDeclares(root, "OPENROUTER_API_KEY")).toBe(false);
    rmSync(root, { recursive: true, force: true });
  });

  test("does not match a variable whose name merely starts the same", () => {
    const root = withEnvFile("OPENROUTER_API_KEY_OLD=sk-secret\n");
    expect(dotenvDeclares(root, "OPENROUTER_API_KEY")).toBe(false);
    rmSync(root, { recursive: true, force: true });
  });

  test("no file at all is not a declaration", () => {
    const root = withEnvFile(null);
    expect(dotenvDeclares(root, "OPENROUTER_API_KEY")).toBe(false);
    rmSync(root, { recursive: true, force: true });
  });

  test("dotenvPath names the file the warning tells the user to look at", () => {
    expect(dotenvPath("/work/project")).toContain(".env");
  });
});
