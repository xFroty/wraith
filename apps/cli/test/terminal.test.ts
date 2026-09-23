import { describe, expect, test } from "bun:test";
import {
  ctrlBackspace,
  displayPath,
  legacyConsole,
  nativeSelectKey,
  tmuxMouseNotice,
} from "../src/terminal";

/**
 * The questions the front end may not ask itself, because `apps/tui` reads no
 * environment (§4).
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

describe("the byte Ctrl+Backspace arrives as", () => {
  // Backwards, and plain Backspace would delete whole words.
  test("DEL on a Windows console, ^H everywhere else", () => {
    expect(ctrlBackspace("win32")).toBe(String.fromCharCode(127));
    expect(ctrlBackspace("linux")).toBe("\b");
    expect(ctrlBackspace("darwin")).toBe("\b");
  });
});

describe("the key that gives a drag back to the terminal", () => {
  test("Shift, except in the two Apple terminals", () => {
    expect(nativeSelectKey({ WT_SESSION: "1" })).toBe("Shift");
    expect(nativeSelectKey({})).toBe("Shift");
    expect(nativeSelectKey({ TERM_PROGRAM: "iTerm.app" })).toBe("Option");
    expect(nativeSelectKey({ TERM_PROGRAM: "Apple_Terminal" })).toBe("Fn");
  });
});

describe("tmux holding on to the mouse", () => {
  const reads = (value: string) => async () => value;

  test("outside tmux nothing is asked", async () => {
    let asked = false;
    const notice = await tmuxMouseNotice({}, async () => {
      asked = true;
      return "off";
    });
    expect(notice).toBeUndefined();
    expect(asked).toBe(false);
  });

  test("mouse off inside tmux is worth one line, with the fix in it", async () => {
    const notice = await tmuxMouseNotice({ TMUX: "/tmp/tmux-1000/default,1,0" }, reads("off"));
    expect(notice).toContain("set -g mouse on");
  });

  test("mouse on says nothing", async () => {
    expect(await tmuxMouseNotice({ TMUX: "/tmp/t,1,0" }, reads("on"))).toBeUndefined();
  });

  /** A guess would be a false alarm on every start; silence is the honest answer. */
  test("a tmux that cannot be asked says nothing", async () => {
    const notice = await tmuxMouseNotice({ TMUX: "/tmp/t,1,0" }, async () => {
      throw new Error("no server running");
    });
    expect(notice).toBeUndefined();
  });
});
