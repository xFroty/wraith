import { describe, expect, test } from "bun:test";
import { editorName, editorHandle, opensAWindow } from "../src/editor";

/**
 * Which editor, and whether it wants the terminal.
 *
 * The second question is the one that matters: get it wrong for a window
 * editor and the front end blanks itself for nothing; get it wrong for a
 * terminal editor and the editor draws underneath a front end still repainting
 * over it. Only the first of those is recoverable by looking at the screen,
 * which is why an unknown name suspends.
 */

describe("reading the program out of a command line", () => {
  test("a bare name, a flag, and a quoted path all give the same shape", () => {
    expect(editorName("vim")).toBe("vim");
    expect(editorName("code --wait")).toBe("code");
    expect(editorName(String.raw`"C:\Program Files\Notepad++\notepad++.exe" -multiInst`)).toBe(
      "notepad++",
    );
  });

  test("the extension and the case go, because neither identifies anything", () => {
    expect(editorName("NOTEPAD.EXE")).toBe("notepad");
    expect(editorName("/usr/bin/nano")).toBe("nano");
  });

  test("nothing at all is a name of nothing rather than a crash", () => {
    expect(editorName("")).toBe("");
    expect(editorName("   ")).toBe("");
  });
});

describe("does it want the terminal", () => {
  test("the ones that open a window do not", () => {
    for (const command of ["notepad", "code --wait", "subl", "gvim", "zed"]) {
      expect(opensAWindow(command)).toBe(true);
    }
  });

  test("an unknown editor is assumed to be a terminal one", () => {
    // The safe direction. `hx`, `micro` and every editor nobody has heard of
    // land here, and a wrongly suspended window editor merely blinks.
    for (const command of ["vim", "nano", "hx", "something-nobody-listed"]) {
      expect(opensAWindow(command)).toBe(false);
    }
  });
});

describe("the override", () => {
  /**
   * The list is a guess, so it is wrong for somebody. These two settings are
   * what that person types instead of filing a bug — the same reason
   * `tui.mouse` existed before anybody asked for it (§8.3.3).
   */
  test("always and never beat the guess in both directions", () => {
    const previous = process.env.EDITOR;
    process.env.EDITOR = "notepad";
    try {
      expect(editorHandle("auto").needsTerminal).toBe(false);
      expect(editorHandle("always").needsTerminal).toBe(true);

      process.env.EDITOR = "vim";
      expect(editorHandle("auto").needsTerminal).toBe(true);
      expect(editorHandle("never").needsTerminal).toBe(false);
    } finally {
      if (previous === undefined) delete process.env.EDITOR;
      else process.env.EDITOR = previous;
    }
  });
});
