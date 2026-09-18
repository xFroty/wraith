import { stripAnsi } from "@wraith-ai/ui-kit";
import type { TranscriptLine } from "./state";

/**
 * Finding a line again in a conversation the terminal cannot scroll.
 *
 * Matching is done on the stripped text: a query of `31m` must not hit a colour
 * code, which is all a raw `includes` over a painted line would give.
 */

/** Transcript line indices containing `query`, case-insensitively, in order. */
export function findMatches(lines: readonly TranscriptLine[], query: string): number[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") return [];

  const found: number[] = [];
  for (const [index, line] of lines.entries()) {
    if (stripAnsi(line.text).toLowerCase().includes(needle)) found.push(index);
  }
  return found;
}

/** Steps through the matches, wrapping. `-1` when there is nothing to step to. */
export function stepMatch(
  matches: readonly number[],
  current: number,
  delta: number,
): number {
  if (matches.length === 0) return -1;
  const length = matches.length;
  return (((current + delta) % length) + length) % length;
}
