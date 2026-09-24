import type { FileChange } from "@wraith-ai/core";
import { highlight, languageForPath } from "./highlight";
import { withBackground } from "./plain";
import { plainTheme, type Theme } from "./theme";

/**
 * A unified diff for what a tool changed on disk (§8.1).
 *
 * Not markdown, and deliberately not part of that renderer: `write_file` and
 * `edit_file` are the calls a person most wants to see before approving, and
 * "here is the new file" is not an answer to "what will you change".
 *
 * The algorithm is ours rather than a dependency, which is affordable because
 * of the first two steps: identical head and tail are removed before anything
 * quadratic starts, and an edit to a large file usually differs in a handful of
 * lines. What is left is bounded, and when it is not, saying so beats spending
 * a second on a diff nobody will read line by line.
 *
 * Drawn the way Codex and Claude Code draw it: a line number on every line, the
 * sign in a column of its own, and — where the theme has backgrounds — the code
 * highlighted, with the change marked by a tint behind it rather than by a
 * colour that would drown the highlighting.
 */

export interface DiffOptions {
  theme?: Theme;
  /** Unchanged lines kept around each change. */
  context?: number;
  /** Shown in the header, when there is one to show. */
  path?: string;
  /** Where `before` and `after` start in the file, so the gutter names real lines. */
  startLine?: number;
  /** A language name or extension; highlighted only where the theme has diff backgrounds. */
  language?: string | undefined;
  /** Text above the fragment, read by the highlighter and never drawn (`FileChange.lead`). */
  lead?: string | undefined;
}

/** Above this many lines on each side, after trimming, the shape is summarised instead. */
const LCS_LIMIT = 1500;

/** A tab's width depends on the column it starts in, and the gutter moves every column. */
const TAB = "    ";

export function formatDiff(before: string, after: string, options: DiffOptions = {}): string[] {
  const theme = options.theme ?? plainTheme;
  const context = options.context ?? 3;

  const beforeLines = splitLines(before.replace(/\t/g, TAB));
  const afterLines = splitLines(after.replace(/\t/g, TAB));

  const header = options.path === undefined ? [] : [theme.dim(`--- ${options.path}`)];

  if (before === after) return [...header, theme.dim("(no change)")];

  let head = 0;
  while (
    head < beforeLines.length &&
    head < afterLines.length &&
    beforeLines[head] === afterLines[head]
  ) {
    head += 1;
  }

  let tail = 0;
  while (
    tail < beforeLines.length - head &&
    tail < afterLines.length - head &&
    beforeLines[beforeLines.length - 1 - tail] === afterLines[afterLines.length - 1 - tail]
  ) {
    tail += 1;
  }

  const beforeMiddle = beforeLines.slice(head, beforeLines.length - tail);
  const afterMiddle = afterLines.slice(head, afterLines.length - tail);

  if (beforeMiddle.length > LCS_LIMIT || afterMiddle.length > LCS_LIMIT) {
    return [
      ...header,
      theme.dim(
        `@@ ${String(beforeMiddle.length)} lines replaced by ${String(afterMiddle.length)} @@`,
      ),
      theme.dim("(too large to show line by line)"),
    ];
  }

  const same = (index: number): Edit => ({ kind: "same", before: index, after: index });
  const edits: Edit[] = [
    ...Array.from({ length: head }, (_, index) => same(index)),
    ...diffLines(beforeMiddle, afterMiddle).map((edit) => shift(edit, head)),
    ...Array.from({ length: tail }, (_, index) => ({
      kind: "same" as const,
      before: beforeLines.length - tail + index,
      after: afterLines.length - tail + index,
    })),
  ];

  const lead = options.lead === undefined ? [] : options.lead.replace(/\t/g, TAB).split("\n");
  const rows = {
    before: codeLines(beforeLines, lead, options.language, theme),
    after: codeLines(afterLines, lead, options.language, theme),
  };
  const lastLine = (options.startLine ?? 1) + Math.max(beforeLines.length, afterLines.length);

  return [
    ...header,
    ...renderHunks(edits, rows, {
      context,
      theme,
      startLine: options.startLine ?? 1,
      width: String(lastLine).length,
    }),
  ];
}

/**
 * Each side highlighted whole, after the lead, and only then cut into lines: a
 * line on its own does not know it sits inside a comment, a string or a
 * `<style>` block that began above it.
 */
function codeLines(
  lines: readonly string[],
  lead: readonly string[],
  language: string | undefined,
  theme: Theme,
): string[] {
  if (theme.addedBackground === undefined || language === undefined || lines.length === 0) {
    return [...lines];
  }
  return highlight([...lead, ...lines].join("\n"), language, theme).slice(lead.length);
}

export interface ChangeOptions {
  theme?: Theme;
  /** Lines of diff shown before the rest is summarised as a count. */
  maxLines?: number;
}

const CHANGE_LINES = 24;

/**
 * What a write did, the way every screen draws it: a `+n −m` count, then the
 * hunks, capped (§8.1). One function for the approval card, the live transcript
 * and a replayed one, so none of them can draw it differently.
 */
export function formatChange(change: FileChange, options: ChangeOptions = {}): string[] {
  const theme = options.theme ?? plainTheme;
  const limit = options.maxLines ?? CHANGE_LINES;
  const stat = diffStat(change.before, change.after);
  const counts = [
    ...(stat.added > 0 ? [theme.added(`+${String(stat.added)}`)] : []),
    ...(stat.removed > 0 ? [theme.removed(`−${String(stat.removed)}`)] : []),
  ].join(" ");

  const hunks = formatDiff(change.before, change.after, {
    theme,
    startLine: change.startLine,
    language: languageForPath(change.path),
    lead: change.lead,
  });
  const shown = hunks.slice(0, limit);
  const hidden = hunks.length - shown.length;

  return [
    ...(counts === "" ? [] : [counts]),
    ...shown,
    ...(hidden > 0 ? [theme.dim(`… ${String(hidden)} more lines`)] : []),
    ...(change.cut === true ? [theme.dim("… the rest of the change is not kept")] : []),
  ];
}

/**
 * A trailing newline is a line terminator, not an empty last line — otherwise
 * every file ends with a phantom line and single-line files report two.
 */
function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** Positions into the `before` and `after` lines, so rows can come from highlighted copies. */
type Edit =
  | { kind: "same"; before: number; after: number }
  | { kind: "remove"; before: number }
  | { kind: "add"; after: number };

function shift(edit: Edit, by: number): Edit {
  switch (edit.kind) {
    case "same":
      return { kind: "same", before: edit.before + by, after: edit.after + by };
    case "remove":
      return { kind: "remove", before: edit.before + by };
    case "add":
      return { kind: "add", after: edit.after + by };
  }
}

/** Longest common subsequence, walked back into a script of edits. */
function diffLines(before: readonly string[], after: readonly string[]): Edit[] {
  const rows = before.length;
  const columns = after.length;
  const table: number[][] = Array.from({ length: rows + 1 }, () => new Array<number>(columns + 1).fill(0));

  for (let row = rows - 1; row >= 0; row -= 1) {
    const current = table[row] as number[];
    const next = table[row + 1] as number[];
    for (let column = columns - 1; column >= 0; column -= 1) {
      current[column] =
        before[row] === after[column]
          ? (next[column + 1] as number) + 1
          : Math.max(next[column] as number, current[column + 1] as number);
    }
  }

  const edits: Edit[] = [];
  let row = 0;
  let column = 0;
  while (row < rows && column < columns) {
    if (before[row] === after[column]) {
      edits.push({ kind: "same", before: row, after: column });
      row += 1;
      column += 1;
    } else if ((table[row + 1]?.[column] ?? 0) >= (table[row]?.[column + 1] ?? 0)) {
      edits.push({ kind: "remove", before: row });
      row += 1;
    } else {
      edits.push({ kind: "add", after: column });
      column += 1;
    }
  }
  while (row < rows) {
    edits.push({ kind: "remove", before: row });
    row += 1;
  }
  while (column < columns) {
    edits.push({ kind: "add", after: column });
    column += 1;
  }

  return edits;
}

interface HunkOptions {
  context: number;
  theme: Theme;
  startLine: number;
  /** Digits in the largest line number, so the gutter stays one column wide. */
  width: number;
}

/** Unchanged runs longer than twice the context are skipped, and the skip is marked. */
function renderHunks(
  edits: readonly Edit[],
  rows: { before: readonly string[]; after: readonly string[] },
  options: HunkOptions,
): string[] {
  const { context, theme, startLine, width } = options;
  const interesting = edits
    .map((edit, index) => (edit.kind === "same" ? -1 : index))
    .filter((index) => index >= 0);
  if (interesting.length === 0) return [theme.dim("(no change)")];

  const gutter = (index: number): string => theme.dim(String(startLine + index).padStart(width));
  const lines: string[] = [];

  const row = (edit: Edit): string => {
    switch (edit.kind) {
      case "same":
        return `${gutter(edit.after)}   ${rows.after[edit.after] ?? ""}`;
      case "add": {
        const code = rows.after[edit.after] ?? "";
        return theme.addedBackground === undefined
          ? `${gutter(edit.after)} ${theme.added(`+ ${code}`)}`
          : withBackground(`${gutter(edit.after)} ${theme.added("+")} ${code}`, theme.addedBackground);
      }
      case "remove": {
        const code = rows.before[edit.before] ?? "";
        return theme.removedBackground === undefined
          ? `${gutter(edit.before)} ${theme.removed(`- ${code}`)}`
          : withBackground(`${gutter(edit.before)} ${theme.removed("-")} ${code}`, theme.removedBackground);
      }
    }
  };

  let cursor = 0;
  while (cursor < interesting.length) {
    const first = interesting[cursor] as number;
    let last = first;
    // Two changes closer than twice the context belong to one hunk; splitting
    // them would repeat the same unchanged lines as both tail and head.
    while (
      cursor + 1 < interesting.length &&
      (interesting[cursor + 1] as number) - last <= context * 2
    ) {
      cursor += 1;
      last = interesting[cursor] as number;
    }
    cursor += 1;

    if (lines.length > 0) lines.push(theme.dim(`${" ".repeat(width)}   …`));
    const start = Math.max(0, first - context);
    const end = Math.min(edits.length - 1, last + context);
    for (let index = start; index <= end; index += 1) lines.push(row(edits[index] as Edit));
  }

  return lines;
}

export interface DiffStat {
  added: number;
  removed: number;
}

/** The one-line version, for a listing that has no room for the diff itself. */
export function diffStat(before: string, after: string): DiffStat {
  const edits = diffLines(splitLines(before), splitLines(after));
  return {
    added: edits.filter((edit) => edit.kind === "add").length,
    removed: edits.filter((edit) => edit.kind === "remove").length,
  };
}
