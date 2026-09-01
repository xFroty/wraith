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

export function insert(edit: Edit, text: string): Edit {
  const cursor = at(edit.draft, edit.cursor);
  return {
    draft: `${edit.draft.slice(0, cursor)}${text}${edit.draft.slice(cursor)}`,
    cursor: cursor + text.length,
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
}

/**
 * The draft as rows, with the caret placed on exactly one of them.
 *
 * Returned as data rather than drawn here so a test can assert where the caret
 * is without reading escape codes out of a rendered frame.
 */
export function composerRows(edit: Edit): ComposerRow[] {
  const cursor = at(edit.draft, edit.cursor);
  const rows: ComposerRow[] = [];
  let offset = 0;

  for (const text of edit.draft.split("\n")) {
    const end = offset + text.length;
    // `<=` on the end, `>=` on the start: the caret after the last character of
    // a line belongs to that line, not to the start of the next one.
    rows.push(cursor >= offset && cursor <= end ? { text, cursor: cursor - offset } : { text });
    offset = end + 1;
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
