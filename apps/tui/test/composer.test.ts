import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { pngAttachment } from "@wraith-ai/testing";
import {
  backspace,
  cleanLine,
  composerRows,
  deleteForward,
  deleteWordBackward,
  insert,
  joinPrompts,
  moveLeft,
  moveLineEnd,
  moveLineStart,
  moveRight,
  pastedPath,
  recallNext,
  recallPrevious,
  takePrompt,
} from "../src/composer";

describe("editing the draft", () => {
  test("inserts at the caret and moves it past what was inserted", () => {
    expect(insert({ draft: "helo", cursor: 3 }, "l")).toEqual({ draft: "hello", cursor: 4 });
  });

  test("a paste lands as one edit, however long it is", () => {
    const pasted = "line one\nline two";
    expect(insert({ draft: "", cursor: 0 }, pasted)).toEqual({
      draft: pasted,
      cursor: pasted.length,
    });
  });

  test("backspace at the start of the draft changes nothing", () => {
    expect(backspace({ draft: "hi", cursor: 0 })).toEqual({ draft: "hi", cursor: 0 });
  });

  test("delete removes forwards and leaves the caret where it was", () => {
    expect(deleteForward({ draft: "hello", cursor: 1 })).toEqual({ draft: "hllo", cursor: 1 });
  });

  test("the caret never leaves the text, whatever it is asked to do", () => {
    expect(moveLeft({ draft: "a", cursor: 0 }).cursor).toBe(0);
    expect(moveRight({ draft: "a", cursor: 9 }).cursor).toBe(1);
  });

  test("Home and End work on the current line, not on the whole prompt", () => {
    const draft = "first\nsecond\nthird";
    const middle = draft.indexOf("second") + 3;
    expect(moveLineStart({ draft, cursor: middle }).cursor).toBe(draft.indexOf("second"));
    expect(moveLineEnd({ draft, cursor: middle }).cursor).toBe(draft.indexOf("second") + 6);
  });

  test("End on the last line stops at the end of the text", () => {
    expect(moveLineEnd({ draft: "one\ntwo", cursor: 5 }).cursor).toBe(7);
  });
});

describe("what a paste may put in the draft", () => {
  /**
   * Windows Terminal pastes line breaks as `\r`. Left in the draft, each one
   * is drawn as a carriage return: the rest of the line overwrites the frame
   * from column zero and the old row shows through the gaps.
   */
  test("a carriage return becomes a line break, alone or before a newline", () => {
    expect(insert({ draft: "", cursor: 0 }, "one\rtwo\r\nthree").draft).toBe("one\ntwo\nthree");
  });

  test("the caret lands after what was actually inserted", () => {
    expect(insert({ draft: "", cursor: 0 }, "a\r\nb")).toEqual({ draft: "a\nb", cursor: 3 });
  });

  test("tabs become spaces and other controls are dropped", () => {
    const ESC = String.fromCharCode(27);
    expect(insert({ draft: "", cursor: 0 }, `\tx${ESC}[31my`).draft).toBe("    x[31my");
  });
});

describe("what a paste may put in a one-line field", () => {
  test("line breaks, tabs and escapes go, and the rest stays as it came", () => {
    const ESC = String.fromCharCode(27);
    expect(cleanLine(`  sk-or\r\n\t-1${ESC}23  `)).toBe("  sk-or-123  ");
  });
});

describe("deleting a word back", () => {
  const at = (draft: string) => deleteWordBackward({ draft, cursor: draft.length });

  test("takes the word and the spaces before the caret", () => {
    expect(at("hello world  ")).toEqual({ draft: "hello ", cursor: 6 });
  });

  test("punctuation is a word of its own, so a path goes piece by piece", () => {
    expect(at("open src/app.ts").draft).toBe("open src/app.");
    expect(at("open src/app.").draft).toBe("open src/app");
  });

  test("a line break goes on its own, never two lines at once", () => {
    expect(at("first\n").draft).toBe("first");
  });

  test("works in the middle of the draft, and does nothing at its start", () => {
    expect(deleteWordBackward({ draft: "one two three", cursor: 7 })).toEqual({
      draft: "one  three",
      cursor: 4,
    });
    expect(deleteWordBackward({ draft: "x", cursor: 0 })).toEqual({ draft: "x", cursor: 0 });
  });

  test("letters beyond ASCII are letters", () => {
    expect(at("zażółć gęślą").draft).toBe("zażółć ");
  });
});

describe("a selection in the draft", () => {
  test("is cut into the rows it spans, in either direction", () => {
    const rows = composerRows({ draft: "one\ntwo", cursor: 1 }, { anchor: 5, focus: 1 });

    expect(rows[0]?.selected).toEqual({ from: 1, to: 3 });
    expect(rows[1]?.selected).toEqual({ from: 0, to: 1 });
  });

  test("an empty one marks nothing", () => {
    const rows = composerRows({ draft: "hello", cursor: 2 }, { anchor: 2, focus: 2 });
    expect(rows[0]?.selected).toBeUndefined();
  });
});

describe("laying the draft out", () => {
  test("the caret sits on exactly one row", () => {
    const rows = composerRows({ draft: "one\ntwo", cursor: 5 });
    expect(rows.map((row) => row.text)).toEqual(["one", "two"]);
    expect(rows[0]?.cursor).toBeUndefined();
    expect(rows[1]?.cursor).toBe(1);
  });

  /**
   * The end of a line and the start of the next are the same offset in the
   * string, and putting the caret on the second is how a composer starts
   * jumping a row ahead of the person typing.
   */
  test("the caret after the last character belongs to that row", () => {
    const rows = composerRows({ draft: "one\ntwo", cursor: 3 });
    expect(rows[0]?.cursor).toBe(3);
    expect(rows[1]?.cursor).toBeUndefined();
  });
});

describe("walking the history", () => {
  const history = ["first", "second", "third"].map((text) => ({ text, attachments: [] }));

  test("the first press of up recalls the newest prompt", () => {
    expect(recallPrevious({ history, draft: "", index: undefined })).toEqual({
      draft: "third",
      cursor: 5,
      attachments: [],
      index: 2,
    });
  });

  test("a prompt comes back with its images", () => {
    const image = pngAttachment();
    const withImage = [{ text: "what is [Image #1]?", attachments: [image] }];
    expect(recallPrevious({ history: withImage, draft: "", index: undefined })?.attachments).toEqual([image]);
  });

  test("walking past the oldest prompt leaves the composer alone", () => {
    expect(recallPrevious({ history, draft: "first", index: 0 })).toBeUndefined();
  });

  test("an empty history has nothing to recall", () => {
    expect(recallPrevious({ history: [], draft: "", index: undefined })).toBeUndefined();
  });

  test("walking forward past the newest empties the composer", () => {
    expect(recallNext({ history, draft: "third", index: 2 })).toEqual({
      draft: "",
      cursor: 0,
      attachments: [],
      index: undefined,
    });
  });

  test("down does nothing when the draft is the user's own text", () => {
    expect(recallNext({ history, draft: "half written", index: undefined })).toBeUndefined();
  });
});

describe("images in the draft", () => {
  const one = pngAttachment(1, 1);
  const two = pngAttachment(2, 2);
  const three = pngAttachment(3, 3);

  test("only the images whose markers remain are sent, numbered again from 1", () => {
    expect(takePrompt("see [Image #3] and [Image #1]", [one, two, three])).toEqual({
      text: "see [Image #1] and [Image #2]",
      attachments: [three, one],
    });
  });

  test("a marker typed by hand that names no image stays text", () => {
    expect(takePrompt("about [Image #4]", [one])).toEqual({ text: "about [Image #4]", attachments: [] });
  });

  test("prompts handed back by a cancel keep naming their own images", () => {
    expect(
      joinPrompts([
        { text: "first [Image #1]", attachments: [one] },
        { text: "", attachments: [] },
        { text: "then [Image #1] and [Image #2]", attachments: [two, three] },
      ]),
    ).toEqual({ draft: "first [Image #1]\n\nthen [Image #2] and [Image #3]", attachments: [one, two, three] });
  });

  test("a paste that names one image file is that file", () => {
    expect(pastedPath("C:\\Users\\me\\shot.png")).toBe("C:\\Users\\me\\shot.png");
    expect(pastedPath('"C:\\My Pictures\\shot.PNG"')).toBe("C:\\My Pictures\\shot.PNG");
    expect(pastedPath("/Users/me/my\\ shot.jpg")).toBe("/Users/me/my shot.jpg");
    expect(pastedPath(pathToFileURL(join(tmpdir(), "a b.webp")).href)).toBe(join(tmpdir(), "a b.webp"));
  });

  test("anything else stays text and is never read", () => {
    expect(pastedPath("notes.txt")).toBeUndefined();
    expect(pastedPath("look at shot.png please")).toBeUndefined();
    expect(pastedPath("a.png\nb.png")).toBeUndefined();
  });
});
