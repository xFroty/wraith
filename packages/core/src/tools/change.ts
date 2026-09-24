/**
 * What a write did to a file, for a screen to draw as a diff (§8.1).
 *
 * Never part of a tool's `output`: that goes to the model, and a diff there
 * would put the file into the context on every edit. It travels beside the
 * output instead — in the approval request, the `tool-result` event and a
 * `change` record — none of which reaches the model.
 */

/** A write as its tool sees it: the whole file, before and after. */
export interface FileEdit {
  path: string;
  before: string;
  after: string;
}

/**
 * The same write cut down to the region that changed, which is the shape every
 * screen draws and the log keeps — two copies of a file per write would swell
 * the log for lines nobody looks at.
 */
export interface FileChange extends FileEdit {
  /** Line in the file where `before` and `after` start, 1-based. */
  startLine: number;
  /** Lines past the cap were dropped from both sides. */
  cut?: boolean;
  /**
   * Lines just above the fragment, never shown. A highlighter reads them first,
   * or it cannot know the fragment starts inside a comment, a string or a
   * `<style>` block — the CSS of an HTML file would come out uncoloured.
   */
  lead?: string;
}

/** Unchanged lines kept on each side of the change. */
const CONTEXT_LINES = 3;
/** Per side; a screen shows far fewer, the log keeps enough to scroll. */
const MAX_LINES = 200;
/** Enough to reach the opening of most blocks, cheap enough to keep with every write. */
const LEAD_LINES = 40;

export function compactChange(edit: FileEdit): FileChange {
  // A CR would return the cursor mid-line and overwrite the frame (§8.3.2).
  const before = splitLines(edit.before.replace(/\r\n/g, "\n"));
  const after = splitLines(edit.after.replace(/\r\n/g, "\n"));

  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head += 1;

  let tail = 0;
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) {
    tail += 1;
  }

  const from = Math.max(0, head - CONTEXT_LINES);
  const dropped = Math.max(0, tail - CONTEXT_LINES);
  let keptBefore = before.slice(from, before.length - dropped);
  let keptAfter = after.slice(from, after.length - dropped);

  const cut = keptBefore.length > MAX_LINES || keptAfter.length > MAX_LINES;
  if (cut) {
    keptBefore = keptBefore.slice(0, MAX_LINES);
    keptAfter = keptAfter.slice(0, MAX_LINES);
  }

  // Above `from` both sides are the same text, so either one serves as the lead.
  const lead = before.slice(Math.max(0, from - LEAD_LINES), from);

  return {
    path: edit.path,
    startLine: from + 1,
    before: keptBefore.join("\n"),
    after: keptAfter.join("\n"),
    ...(cut ? { cut: true } : {}),
    ...(lead.length === 0 ? {} : { lead: lead.join("\n") }),
  };
}

/** A trailing newline ends the last line rather than starting an empty one. */
function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}
