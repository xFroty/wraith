import { describe, expect, test } from "bun:test";
import { displayPath, legacyConsole } from "../src/terminal";

/**
 * The two questions the front end may not ask itself, because `apps/tui` reads
 * no environment (§4).
 */

describe("the directory as a person writes it", () => {
  test("home becomes a tilde, on either kind of separator", () => {
    expect(displayPath("/home/piotr/code/wraith", "/home/piotr")).toBe("~/code/wraith");
    expect(displayPath("C:\\Users\\piotr\\code", "C:\\Users\\piotr")).toBe("~/code");
  });

  test("home itself is just the tilde", () => {
    expect(displayPath("/home/piotr", "/home/piotr")).toBe("~");
  });

  /** A sibling directory is not inside home, however much the prefix matches. */
  test("a name that merely starts the same is left alone", () => {
    expect(displayPath("/home/piotrek/code", "/home/piotr")).toBe("/home/piotrek/code");
  });

  test("somewhere else keeps its own path", () => {
    expect(displayPath("H:\\Projekty\\AI-agent", "C:\\Users\\piotr")).toBe("H:/Projekty/AI-agent");
  });
});

describe("whether the console can draw the glyphs", () => {
  test("a terminal that announces itself is trusted", () => {
    expect(legacyConsole({ WT_SESSION: "1" })).toBe(false);
    expect(legacyConsole({ TERM_PROGRAM: "vscode" })).toBe(false);
  });

  test("elsewhere the question does not arise", () => {
    // Everything but the legacy Windows console substitutes missing glyphs.
    if (process.platform !== "win32") expect(legacyConsole({})).toBe(false);
  });
});
