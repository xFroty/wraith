import { fileURLToPath } from "node:url";
import type { Attachment, UserInput } from "@wraith-ai/core";

/**
 * Editing the prompt, as plain functions over `{ draft, cursor }`.
 *
 * The rules a keypress applies: what a paste does to the cursor, what `Home`
 * means in a multi-line prompt, and when `↑` walks the history instead of
 * moving the caret.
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
 * that moves the cursor. Windows Terminal pastes `\r`, which is drawn as a
 * carriage return over the frame, so it becomes `\n`. A tab becomes four
 * spaces: a terminal jumps to its next stop, and the layout does not.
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
 * one run of word characters or one run of punctuation. A line break is a word
 * of its own, so the key never swallows two lines at once.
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
 * A selection, when given as draft offsets in either order, is cut into the
 * rows it spans.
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
    // The caret after a line's last character belongs to that line, not to
    // the start of the next one.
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
  history: readonly UserInput[];
  /** Where `↑` has walked to; absent means the draft is the user's own text. */
  index?: number | undefined;
  draft: string;
}

export interface Recalled {
  draft: string;
  cursor: number;
  attachments: readonly Attachment[];
  index?: number | undefined;
}

/**
 * One step back through this session's prompts, images included. The unsent
 * draft is not saved while walking back. Returns `undefined` when there is
 * nothing further back, so the caller can leave the composer alone.
 */
export function recallPrevious(state: History): Recalled | undefined {
  if (state.history.length === 0) return undefined;
  const index = state.index === undefined ? state.history.length - 1 : state.index - 1;
  if (index < 0) return undefined;
  return recalled(state.history[index], index);
}

/** Forward again, ending on an empty composer rather than on the oldest prompt. */
export function recallNext(state: History): Recalled | undefined {
  if (state.index === undefined) return undefined;
  const index = state.index + 1;
  if (index >= state.history.length) return { draft: "", cursor: 0, attachments: [], index: undefined };
  return recalled(state.history[index], index);
}

function recalled(prompt: UserInput | undefined, index: number): Recalled {
  const draft = prompt?.text ?? "";
  return { draft, cursor: draft.length, attachments: prompt?.attachments ?? [], index };
}

const IMAGE_FILE = /\.(png|jpe?g|gif|webp)$/i;

/**
 * The image file a paste names, if it names one and nothing else: a dragged
 * file arrives as its path, quoted when it has spaces, escaped on macOS, or as
 * a `file://` address. Only an image's extension counts, so a pasted path to
 * anything else stays text and is never read.
 */
export function pastedPath(text: string): string | undefined {
  let path = text.trim();
  if (path === "" || path.includes("\n")) return undefined;
  const quoted = /^(["'])(.*)\1$/.exec(path);
  if (quoted !== null) path = quoted[2] ?? "";
  if (path.startsWith("file://")) {
    try {
      path = fileURLToPath(path);
    } catch {
      return undefined;
    }
  }
  path = path.replace(/\\ /g, " ");
  return IMAGE_FILE.test(path) ? path : undefined;
}

/** What a pasted image leaves in the draft, never its name or path. */
export function imageMarker(number: number): string {
  return `[Image #${String(number)}]`;
}

const MARKER = /\[Image #(\d+)\]/g;

/**
 * The prompt a draft sends: the images its markers still name, in the order
 * they appear, numbered from 1 again. Deleting a marker drops its image.
 */
export function takePrompt(draft: string, attachments: readonly Attachment[]): UserInput {
  const order: number[] = [];
  for (const match of draft.matchAll(MARKER)) {
    const index = Number(match[1]) - 1;
    if (attachments[index] !== undefined && !order.includes(index)) order.push(index);
  }
  const text = draft.replace(MARKER, (marker, number: string) => {
    const at = order.indexOf(Number(number) - 1);
    return at === -1 ? marker : imageMarker(at + 1);
  });
  return { text, attachments: order.map((index) => attachments[index] as Attachment) };
}

/**
 * Prompts handed back by a cancel, and the draft after them, as one draft.
 * Each one's markers move past the images before it, so two `[Image #1]`
 * still name two images.
 */
export function joinPrompts(prompts: readonly UserInput[]): { draft: string; attachments: Attachment[] } {
  const texts: string[] = [];
  const attachments: Attachment[] = [];
  for (const prompt of prompts) {
    if (prompt.text.trim() === "" && prompt.attachments.length === 0) continue;
    const offset = attachments.length;
    texts.push(
      prompt.text.replace(MARKER, (marker, number: string) =>
        Number(number) <= prompt.attachments.length ? imageMarker(Number(number) + offset) : marker,
      ),
    );
    attachments.push(...prompt.attachments);
  }
  return { draft: texts.join("\n\n"), attachments };
}
