/**
 * Editing the prompt, as plain functions over `{ draft, cursor }`.
 *
 * Separate from the component that draws it because this is where the rules
 * are — what a paste does to the cursor, what `Home` means on the third line of
 * a multi-line prompt, when `↑` walks the history instead of moving the caret.
 * Rules inside a React component are rules only a rendered frame can check.
 */

export interface Edit {
  draft: string;
  cursor: number;
}

/** Clamps into the draft, so no caller can leave the caret outside the text. */
function at(draft: string, cursor: number): number {
  return Math.max(0, Math.min(cursor, draft.length));
}

// Every C0 control but the newline, plus DEL: none of them draws as a character.
const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f]/g;

/**
 * Text as the composer may hold it: `\n` for a line break and nothing else
 * that moves the cursor.
 *
 * Windows Terminal pastes line breaks as `\r`, and a `\r` left in the draft is
 * drawn as a carriage return — the rest of the line is written over the frame
 * from column zero and leaves the old row showing through. Tabs are expanded
 * for the same reason: a terminal jumps to its next tab stop, and the layout
 * measured something else.
 */
export function cleanInput(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").replace(CONTROL, "");
}

// Every C0 control and DEL, the newline included.
const LINE_CONTROL = /[\u0000-\u001f\u007f]/g;

/**
 * Text as a one-line field may hold it. `trim()` where the answer is used takes
 * the ends, not a break in the middle of a key copied from a hard-wrapping terminal.
 */
export function cleanLine(text: string): string {
  return text.replace(LINE_CONTROL, "");
}

export function insert(edit: Edit, text: string): Edit {
  const cursor = at(edit.draft, edit.cursor);
  const clean = cleanInput(text);
  return {
    draft: `${edit.draft.slice(0, cursor)}${clean}${edit.draft.slice(cursor)}`,
    cursor: cursor + clean.length,
  };
}

export function backspace(edit: Edit): Edit {
  const cursor = at(edit.draft, edit.cursor);
  if (cursor === 0) return { draft: edit.draft, cursor };
  return {
    draft: `${edit.draft.slice(0, cursor - 1)}${edit.draft.slice(cursor)}`,
    cursor: cursor - 1,
  };
}

/**
 * `Ctrl+Backspace`, `Ctrl+W`, `Alt+Backspace`: back over the spaces, then over
 * one run of word characters or one run of punctuation — so `src/app.ts` goes
 * in three presses, as in the editors people bring the habit from. A line
 * break is a word of its own, so the key never swallows two lines at once.
 */
export function deleteWordBackward(edit: Edit): Edit {
  const cursor = at(edit.draft, edit.cursor);
  const draft = edit.draft;
  const word = /[\p{L}\p{N}_]/u;
  const space = /[ ]/;

  let start = cursor;
  while (start > 0 && space.test(draft[start - 1] ?? "")) start -= 1;

  const previous = draft[start - 1] ?? "";
  if (previous === "\n" && start === cursor) {
    start -= 1;
  } else if (word.test(previous)) {
    while (start > 0 && word.test(draft[start - 1] ?? "")) start -= 1;
  } else {
    const punctuation = (character: string): boolean =>
      character !== "" && character !== "\n" && !space.test(character) && !word.test(character);
    while (start > 0 && punctuation(draft[start - 1] ?? "")) start -= 1;
  }

  return { draft: `${draft.slice(0, start)}${draft.slice(cursor)}`, cursor: start };
}

export function deleteForward(edit: Edit): Edit {
  const cursor = at(edit.draft, edit.cursor);
  return { draft: `${edit.draft.slice(0, cursor)}${edit.draft.slice(cursor + 1)}`, cursor };
}

export function moveLeft(edit: Edit): Edit {
  return { draft: edit.draft, cursor: Math.max(0, at(edit.draft, edit.cursor) - 1) };
}

export function moveRight(edit: Edit): Edit {
  return { draft: edit.draft, cursor: at(edit.draft, edit.cursor + 1) };
}

/** Start of the current line, not of the prompt: a multi-line draft has both. */
export function moveLineStart(edit: Edit): Edit {
  const cursor = at(edit.draft, edit.cursor);
  return { draft: edit.draft, cursor: edit.draft.lastIndexOf("\n", cursor - 1) + 1 };
}

export function moveLineEnd(edit: Edit): Edit {
  const cursor = at(edit.draft, edit.cursor);
  const next = edit.draft.indexOf("\n", cursor);
  return { draft: edit.draft, cursor: next === -1 ? edit.draft.length : next };
}

export interface ComposerRow {
  text: string;
  /** Column the caret sits at, when it is on this row. May equal `text.length`. */
  cursor?: number;
  /** The part of this row a mouse selection covers, in the row's own offsets. */
  selected?: { from: number; to: number };
}

/**
 * The draft as rows, with the caret placed on exactly one of them.
 *
 * Returned as data rather than drawn here so a test can assert where the caret
 * is without reading escape codes out of a rendered frame. A selection, when
 * given as draft offsets in either order, is cut into the rows it spans.
 */
export function composerRows(
  edit: Edit,
  selection?: { anchor: number; focus: number } | undefined,
): ComposerRow[] {
  const cursor = at(edit.draft, edit.cursor);
  const start = selection === undefined ? 0 : Math.min(selection.anchor, selection.focus);
  const end = selection === undefined ? 0 : Math.max(selection.anchor, selection.focus);
  const rows: ComposerRow[] = [];
  let offset = 0;

  for (const text of edit.draft.split("\n")) {
    const rowEnd = offset + text.length;
    // `<=` on the end, `>=` on the start: the caret after the last character of
    // a line belongs to that line, not to the start of the next one.
    const row: ComposerRow =
      cursor >= offset && cursor <= rowEnd ? { text, cursor: cursor - offset } : { text };
    const from = Math.max(start, offset);
    const to = Math.min(end, rowEnd);
    if (from < to) row.selected = { from: from - offset, to: to - offset };
    rows.push(row);
    offset = rowEnd + 1;
  }

  return rows;
}

export interface History {
  history: readonly string[];
  /** Where `↑` has walked to; absent means the draft is the user's own text. */
  index?: number | undefined;
  draft: string;
}

export interface Recalled {
  draft: string;
  cursor: number;
  index?: number | undefined;
}

/**
 * One step back through this session's prompts.
 *
 * The unsent draft is not saved on the way past: a person who presses `↑` is
 * looking for something they already sent, and the alternative — a hidden slot
 * that reappears at the end of the walk — is a rule nobody guesses from the
 * outside. Returns `undefined` when there is nothing further back, so the
 * caller can leave the composer alone rather than clear it.
 */
export function recallPrevious(state: History): Recalled | undefined {
  if (state.history.length === 0) return undefined;
  const index = state.index === undefined ? state.history.length - 1 : state.index - 1;
  if (index < 0) return undefined;
  const draft = state.history[index] ?? "";
  return { draft, cursor: draft.length, index };
}

/** Forward again, ending on an empty composer rather than on the oldest prompt. */
export function recallNext(state: History): Recalled | undefined {
  if (state.index === undefined) return undefined;
  const index = state.index + 1;
  if (index >= state.history.length) return { draft: "", cursor: 0, index: undefined };
  const draft = state.history[index] ?? "";
  return { draft, cursor: draft.length, index };
}
