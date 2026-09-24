import { describe, expect, test } from "bun:test";
import { colourDepthOf } from "../src/io";

/**
 * L1 — how many colours the terminal admits to, which decides whether a diff
 * gets backgrounds or coloured lines (§8.1). The environment is passed in, so
 * each case says what a real terminal sets.
 */
describe("colourDepthOf", () => {
  test("believes a terminal that announces 24-bit colour", () => {
    expect(colourDepthOf({ COLORTERM: "truecolor" }, "linux")).toBe("truecolor");
    expect(colourDepthOf({ COLORTERM: "24bit" }, "linux")).toBe("truecolor");
  });

  test("knows the terminals that support it without saying so", () => {
    expect(colourDepthOf({}, "win32")).toBe("truecolor");
    expect(colourDepthOf({ WT_SESSION: "x" }, "linux")).toBe("truecolor");
    expect(colourDepthOf({ TERM_PROGRAM: "iTerm.app" }, "darwin")).toBe("truecolor");
  });

  test("falls back to 256 colours, then to the sixteen every terminal has", () => {
    expect(colourDepthOf({ TERM: "xterm-256color" }, "linux")).toBe("256");
    expect(colourDepthOf({ TERM: "xterm" }, "linux")).toBe("basic");
    expect(colourDepthOf({}, "linux")).toBe("basic");
  });
});
