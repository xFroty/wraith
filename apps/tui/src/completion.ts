/**
 * What the half-written line is asking to have finished: the slash menu and
 * `@path`. Kept out of the controller so it is testable without a terminal.
 */

export type CompletionKind = "commands" | "paths" | "models" | "efforts";

/** Commands whose argument has a menu of its own (§5.9.1). */
const ARGUMENT_MENUS: Readonly<Record<string, CompletionKind>> = {
  model: "models",
  effort: "efforts",
};

export interface CompletionSpan {
  kind: CompletionKind;
  /** Typed so far, without the `/` or `@` that introduced it. */
  query: string;
  /** The span of the draft an accepted row replaces. */
  from: number;
  to: number;
}

function tokenEnd(draft: string, from: number): number {
  const rest = draft.slice(from).search(/\s/);
  return rest === -1 ? draft.length : from + rest;
}

/**
 * A slash command counts only in the first word: over `/model gpt` a menu of
 * command names would be offering to replace an argument it does not read.
 * The argument has a menu of its own where the command has one.
 */
export function completionAt(draft: string, cursor: number): CompletionSpan | undefined {
  const at = Math.max(0, Math.min(cursor, draft.length));

  if (draft.startsWith("/")) {
    const end = tokenEnd(draft, 0);
    if (at <= end) return { kind: "commands", query: draft.slice(1, at), from: 0, to: end };

    const kind = ARGUMENT_MENUS[draft.slice(1, end)];
    if (kind !== undefined) {
      const from = end + (draft.slice(end).length - draft.slice(end).trimStart().length);
      const to = tokenEnd(draft, from);
      if (at >= from && at <= to) return { kind, query: draft.slice(from, at), from, to };
    }
  }

  const before = draft.slice(0, at);
  const start = Math.max(before.lastIndexOf(" "), before.lastIndexOf("\n")) + 1;
  const token = draft.slice(start, at);
  if (token.startsWith("@")) {
    return { kind: "paths", query: token.slice(1), from: start, to: at };
  }

  return undefined;
}

/** No trailing space after a directory, so `@src/` carries on into the next segment. */
export function applyCompletion(
  draft: string,
  span: CompletionSpan,
  value: string,
): { draft: string; cursor: number } {
  const suffix = value.endsWith("/") ? "" : " ";
  const head = `${draft.slice(0, span.from)}${value}${suffix}`;
  return { draft: `${head}${draft.slice(span.to)}`, cursor: head.length };
}

/** Subsequence matching: prefixes first, then letters typed in a row, then the rest. */
export function fuzzyScore(candidate: string, query: string): number | undefined {
  if (query === "") return 0;

  const haystack = candidate.toLowerCase();
  const needle = query.toLowerCase();
  if (haystack.startsWith(needle)) return 1000 - candidate.length;

  let score = 0;
  let at = 0;
  let previous = -2;

  for (const character of needle) {
    const found = haystack.indexOf(character, at);
    if (found === -1) return undefined;
    score += found === previous + 1 ? 10 : 1;
    previous = found;
    at = found + 1;
  }

  return score - candidate.length;
}

/** Everything that matches, best first, ties in their original order. */
export function fuzzyRank<T>(
  items: readonly T[],
  query: string,
  text: (item: T) => string,
): T[] {
  return items
    .map((item, position) => ({ item, position, score: fuzzyScore(text(item), query) }))
    .filter((hit): hit is { item: T; position: number; score: number } => hit.score !== undefined)
    .sort((left, right) => right.score - left.score || left.position - right.position)
    .map((hit) => hit.item);
}
