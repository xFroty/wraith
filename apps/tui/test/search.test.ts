import { describe, expect, test } from "bun:test";
import type { TranscriptLine } from "../src/state";
import { findMatches, stepMatch } from "../src/search";

/**
 * Searching a transcript that is already painted.
 *
 * The one that would go unnoticed is the colour codes: every line in the
 * transcript carries them, so a raw `includes` finds hits nobody typed and
 * misses the word they did.
 */

const ESC = String.fromCharCode(27);
const paint = (text: string): string => `${ESC}[31m${text}${ESC}[0m`;

const lines = (texts: readonly string[]): TranscriptLine[] =>
  texts.map((text) => ({ text, role: "assistant" }));

describe("finding a line", () => {
  test("matches the words, not the escape codes around them", () => {
    const transcript = lines([paint("the answer"), "plain line", paint("another answer")]);

    expect(findMatches(transcript, "answer")).toEqual([0, 2]);
    // `31m` is in every painted line and in none of them as far as a reader is
    // concerned. This is the assertion the whole `stripAnsi` call exists for.
    expect(findMatches(transcript, "31m")).toEqual([]);
  });

  test("case does not matter, because nobody remembers it", () => {
    expect(findMatches(lines(["Refactor the Loop"]), "loop")).toEqual([0]);
  });

  test("an empty query matches nothing rather than everything", () => {
    expect(findMatches(lines(["a", "b"]), "")).toEqual([]);
    expect(findMatches(lines(["a", "b"]), "   ")).toEqual([]);
  });
});

describe("stepping between matches", () => {
  const matches = [3, 9, 14];

  test("forwards and backwards, wrapping at both ends", () => {
    expect(stepMatch(matches, 0, 1)).toBe(1);
    expect(stepMatch(matches, 2, 1)).toBe(0);
    expect(stepMatch(matches, 0, -1)).toBe(2);
  });

  test("nothing to step to is nothing, not a position", () => {
    expect(stepMatch([], 0, 1)).toBe(-1);
  });
});
