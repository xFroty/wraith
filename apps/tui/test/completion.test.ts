import { describe, expect, test } from "bun:test";
import { applyCompletion, completionAt, fuzzyRank, fuzzyScore } from "../src/completion";

describe("what the cursor is inside", () => {
  test("the first word of a slash line is a command", () => {
    expect(completionAt("/mod", 4)).toEqual({ kind: "commands", query: "mod", from: 0, to: 4 });
  });

  test("an argument is not a command, and has a menu only where its command has one", () => {
    expect(completionAt("/rename gpt", 11)).toBeUndefined();
    expect(completionAt("/model gpt", 10)).toEqual({ kind: "models", query: "gpt", from: 7, to: 10 });
    expect(completionAt("/effort ", 8)).toEqual({ kind: "efforts", query: "", from: 8, to: 8 });
  });

  test("the argument is replaced whole, from wherever the cursor sits in it", () => {
    expect(completionAt("/model  opus-5 ", 10)).toEqual({ kind: "models", query: "op", from: 8, to: 14 });
  });

  test("a command completed from the middle replaces the whole word", () => {
    // The cursor sits after `/mo`, but accepting has to take `del` with it.
    expect(completionAt("/model", 3)).toEqual({ kind: "commands", query: "mo", from: 0, to: 6 });
  });

  test("an @ token is a path, wherever in the line it sits", () => {
    expect(completionAt("look at @src/ap", 15)).toEqual({
      kind: "paths",
      query: "src/ap",
      from: 8,
      to: 15,
    });
  });

  test("ordinary prose asks for nothing", () => {
    expect(completionAt("what does this do", 9)).toBeUndefined();
    expect(completionAt("", 0)).toBeUndefined();
  });
});

describe("taking a row", () => {
  test("puts the value in and leaves the cursor after it", () => {
    const span = completionAt("/mod", 4);
    expect(applyCompletion("/mod", span!, "/model")).toEqual({ draft: "/model ", cursor: 7 });
  });

  test("keeps a directory open for the next segment", () => {
    const span = completionAt("read @ap", 8);
    expect(applyCompletion("read @ap", span!, "@apps/")).toEqual({
      draft: "read @apps/",
      cursor: 11,
    });
  });

  test("keeps what follows the token", () => {
    const span = completionAt("@ap and more", 3);
    expect(applyCompletion("@ap and more", span!, "@apps/").draft).toBe("@apps/ and more");
  });
});

describe("ranking", () => {
  test("a prefix beats letters found scattered", () => {
    const ranked = fuzzyRank(["compaction", "model"], "mo", (item) => item);
    expect(ranked[0]).toBe("model");
  });

  test("letters out of order match nothing", () => {
    expect(fuzzyScore("model", "lm")).toBeUndefined();
  });

  test("an empty query keeps every item in its own order", () => {
    expect(fuzzyRank(["b", "a"], "", (item) => item)).toEqual(["b", "a"]);
  });
});
