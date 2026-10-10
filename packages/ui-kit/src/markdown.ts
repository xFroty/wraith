import { marked, type Token, type Tokens } from "marked";
import stringWidth from "string-width";
import wrapAnsi from "wrap-ansi";
import { highlight, type HighlightFn } from "./highlight";
import { plainTheme, type Paint, type Theme } from "./theme";

/**
 * Markdown to ANSI lines, in blocks (§8.1).
 *
 * The block boundary is the whole design. A model streams prose in fragments
 * that cut the syntax in half — an unclosed fence, half a bold marker, a list
 * item mid-word — so a renderer that re-parses the whole buffer on every delta
 * both flickers and costs O(n²). Everyone who has solved this arrived at the
 * same shape: the blocks before the last one are settled and never re-render,
 * and only the last one is redrawn as text arrives.
 *
 * `markdownStream` is that split. `renderMarkdown` is the same renderer for
 * text that has stopped arriving — a stored session, a tool result — and shares
 * every line of it, because two renderers would be two appearances for the same
 * message depending on which command showed it.
 */

export interface MarkdownOptions {
  /** Wrap prose, and fit tables, to this many columns. Absent or zero means neither. */
  width?: number;
  theme?: Theme;
  /** Swap or switch off code colouring (§highlight.ts). */
  highlight?: HighlightFn;
}

/**
 * Tables as `TableBlock`s, fitted when they are drawn, for a host that wraps
 * at paint time and so has no width to give (§8.1).
 */
export interface DeferredTables {
  deferTables: true;
}

/** A table, laid out once the width it is drawn at is known (§8.1). */
export interface TableBlock {
  readonly kind: "table";
  /**
   * One entry per row at its natural width — header, rule, then the data. What
   * a search, a copy and an editor take.
   */
  readonly rows: readonly string[];
  /** The same rows fitted to `width` columns, each as the lines it takes. */
  fit(width: number): readonly (readonly string[])[];
}

export type MarkdownLine = string | TableBlock;

export interface MarkdownStream {
  /** Blocks that will never change. Emit once; they are not repeated. */
  committed: string[];
  /** The block still being written. Redraw this on every delta. */
  pending: string[];
  /**
   * The source that produced `pending`. The caller keeps it and appends the
   * next delta to it — a remainder rather than an offset, so nothing depends on
   * whether the lexer normalised the line endings on the way through.
   */
  rest: string;
}

export function markdownStream(buffer: string, options: MarkdownOptions = {}): MarkdownStream {
  const { settled, tail, rest } = splitSettled(buffer);
  // The pending block keeps no trailing separator: it is still being written,
  // and a blank row that appears under the cursor and vanishes when the block
  // settles is exactly the flicker this split exists to remove. The separator
  // arrives with the block, once, when it moves into `committed`.
  const pending = renderTokens(tail, options);
  while (pending[pending.length - 1] === "") pending.pop();
  return { committed: renderTokens(settled, options), pending, rest };
}

/**
 * Where the block in progress starts, without rendering anything.
 *
 * Its own function because `push()` needs only the settled half: rendering the
 * tail there and throwing it away cost a syntax-highlighting pass over a whole
 * open code fence on every delta (§8.1).
 */
function splitSettled(buffer: string): { settled: Token[]; tail: Token[]; rest: string } {
  // Line endings first, because everything below is offsets into this string.
  const source = buffer.replace(/\r\n?/g, "\n");
  const tokens = marked.lexer(source);

  // Held back: the last block *and* any whitespace trailing it. A fragment of
  // spaces at the end of the buffer lexes as a token of its own, which would
  // otherwise settle the block in front of it — and a list is not finished by a
  // blank line, so `"- a\n- b\n  "` would commit the list a keystroke before
  // `"  - nested"` arrived to go inside it.
  let boundary = tokens.length;
  while (boundary > 0 && (tokens[boundary - 1]?.raw ?? "").trim() === "") boundary -= 1;
  const settled = tokens.slice(0, Math.max(0, boundary - 1));
  const prefix = settled.map((token) => token.raw).join("");

  // `raw` is not always a slice of the source: an open list written as `"- "`
  // comes back as `"-\n"`, because the lexer is describing what it parsed, not
  // what it read. Handing that back as the remainder feeds the next delta into
  // a buffer that no longer matches what the caller streamed, and the block
  // boundaries drift — a list splitting into loose paragraphs one character at
  // a time. So the prefix is checked against the source, and when it does not
  // match, nothing is committed this round. Waiting a delta costs a redraw;
  // committing a line that was never there cannot be taken back.
  if (!source.startsWith(prefix)) return { settled: [], tail: tokens, rest: source };

  return { settled, tail: tokens.slice(settled.length), rest: source.slice(prefix.length) };
}

export interface ProseStream<Line extends MarkdownLine = string> {
  /** Feeds a delta and returns the lines that just became final. */
  push(delta: string): Line[];
  /**
   * The block still being written, up to its last finished line. The same
   * array comes back until another line finishes, so a caller can tell by
   * identity that there is nothing new to draw.
   */
  pending(): Line[];
  /** Whether some of the block has arrived but is not in `pending()` yet. */
  holding(): boolean;
  /** The rest of it, once nothing more is coming. Leaves the stream empty. */
  flush(): Line[];
}

/**
 * The buffering half of the split, so no consumer writes its own.
 *
 * `formatEvent` is stateless by design, and `text-delta` has no line
 * boundaries, so somebody has to hold the partial block. If that were the CLI
 * and the TUI separately, they would hold it differently, and the same answer
 * would break into blocks in two places — which is the drift this package
 * exists to prevent (§8.1).
 */
export function createProseStream(
  options: MarkdownOptions & DeferredTables,
): ProseStream<MarkdownLine>;
export function createProseStream(options?: MarkdownOptions): ProseStream;
export function createProseStream(
  options: MarkdownOptions & Partial<DeferredTables> = {},
): ProseStream<MarkdownLine> {
  let buffer = "";
  // The buffer's finished lines as last seen, what of them is shown, and how
  // that renders — so a delta that lands mid-line costs a slice, not a render.
  let whole = "";
  let shown = "";
  let lines: MarkdownLine[] = [];

  const refresh = (): void => {
    const next = buffer.slice(0, buffer.lastIndexOf("\n") + 1);
    if (next === whole) return;
    whole = next;
    const source = showable(whole);
    if (source === shown) return;
    shown = source;
    // The whole source rather than its last block: when a boundary could not
    // be trusted, the buffer still holds blocks nobody has committed.
    lines = renderAll(source, options);
  };

  return {
    push(delta) {
      const step = splitSettled(buffer + delta);
      buffer = step.rest;
      return renderTop(step.settled, options);
    },
    pending() {
      refresh();
      return lines;
    },
    holding() {
      refresh();
      return buffer.slice(shown.length).trim() !== "";
    },
    flush() {
      const rest = renderAll(buffer, options);
      buffer = "";
      whole = "";
      shown = "";
      lines = [];
      return rest;
    },
  };
}

/**
 * What of the block in progress can be shown (§8.1): whole lines, the way Codex
 * and Claude Code stream, because a line cut mid-way can still change what it
 * is. A line that may be a table header waits one line more — until its
 * delimiter row arrives it lexes as a paragraph and would flash as raw pipes.
 */
function showable(whole: string): string {
  const start = whole.lastIndexOf("\n", whole.length - 2) + 1;
  if (!whole.slice(start).includes("|")) return whole;
  const last = marked.lexer(whole).findLast((token) => token.type !== "space");
  return last?.type === "paragraph" ? whole.slice(0, start) : whole;
}

export function renderMarkdown(
  source: string,
  options: MarkdownOptions & DeferredTables,
): MarkdownLine[];
export function renderMarkdown(source: string, options?: MarkdownOptions): string[];
export function renderMarkdown(
  source: string,
  options: MarkdownOptions & Partial<DeferredTables> = {},
): MarkdownLine[] {
  return renderAll(source, options);
}

function renderAll(source: string, options: MarkdownOptions & Partial<DeferredTables>): MarkdownLine[] {
  const lines = renderTop(marked.lexer(source), options);
  while (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/**
 * The top level, where a table may stay a table. Anything nested — a table in
 * a list item or a quote — is drawn as lines at the width the renderer knows,
 * because an object in the middle of an indented block is a design of its own.
 */
function renderTop(
  tokens: readonly Token[],
  options: MarkdownOptions & Partial<DeferredTables>,
): MarkdownLine[] {
  if (options.deferTables !== true) return renderTokens(tokens, options);
  const theme = options.theme ?? plainTheme;
  return tokens.flatMap((token): MarkdownLine[] =>
    token.type === "table" ? [tableBlock(token as Tokens.Table, theme), ""] : renderTokens([token], options),
  );
}

/** Every block is followed by a blank line, so committed and pending concatenate cleanly. */
function renderTokens(tokens: readonly Token[], options: MarkdownOptions): string[] {
  const lines: string[] = [];
  for (const token of tokens) {
    if (token.type === "space") continue;
    const block = renderBlock(token, options);
    if (block.length === 0) continue;
    lines.push(...block, "");
  }
  return lines;
}

function renderBlock(token: Token, options: MarkdownOptions): string[] {
  const theme = options.theme ?? plainTheme;
  const width = options.width ?? 0;

  switch (token.type) {
    case "heading": {
      const heading = token as Tokens.Heading;
      const hashes = "#".repeat(heading.depth);
      return wrap(
        [{ text: `${hashes} `, paint: theme.dim }, ...inlineSpans(heading.tokens, theme, theme.heading)],
        width,
      );
    }

    case "paragraph":
    case "text": {
      const block = token as Tokens.Paragraph | Tokens.Text;
      const spans = block.tokens === undefined
        ? [{ text: block.text, paint: theme.text }]
        : inlineSpans(block.tokens, theme, theme.text);
      return wrap(spans, width);
    }

    case "code": {
      const code = token as Tokens.Code;
      const paint = options.highlight ?? highlight;
      // Never wrapped: a broken line of code is a line of code that lies.
      return paint(code.text, code.lang === "" ? undefined : code.lang, theme);
    }

    case "blockquote": {
      const quote = token as Tokens.Blockquote;
      const bar = theme.dim("│ ");
      return renderTokens(quote.tokens, {
        ...options,
        ...(width > 2 ? { width: width - 2 } : {}),
      })
        .slice(0, -1)
        .map((line) => `${bar}${line}`);
    }

    case "list":
      return renderList(token as Tokens.List, options);

    case "table":
      return layoutTable(cellsOf(token as Tokens.Table), width > 0 ? width : Infinity, theme).flat();

    case "hr":
      return [theme.dim("─".repeat(width > 0 ? Math.min(width, 40) : 40))];

    case "html":
      // Shown rather than interpreted: a terminal has no DOM, and hiding it
      // would silently drop content the model meant to send.
      return (token as Tokens.HTML).raw.trimEnd().split("\n").map((line) => theme.dim(line));

    default: {
      const raw = (token as { raw?: string }).raw ?? "";
      return raw.trim() === "" ? [] : raw.trimEnd().split("\n");
    }
  }
}

function renderList(list: Tokens.List, options: MarkdownOptions): string[] {
  const theme = options.theme ?? plainTheme;
  const width = options.width ?? 0;
  const lines: string[] = [];

  list.items.forEach((item, index) => {
    const marker = list.ordered ? `${String(Number(list.start || 1) + index)}. ` : "• ";
    const indent = " ".repeat(marker.length);
    const box = item.task === true ? (item.checked === true ? "[x] " : "[ ] ") : "";

    // The lexer reports a task twice: as `task`/`checked` on the item, and as a
    // `checkbox` token still sitting in front of its text. Rendering both puts
    // the box on the line and then again on the next one.
    const content = item.tokens.filter((token) => token.type !== "checkbox");

    const body = renderTokens(content, {
      ...options,
      ...(width > marker.length ? { width: width - marker.length } : {}),
    });
    while (body[body.length - 1] === "") body.pop();

    // A tight list is written without blank lines and has to read back that
    // way; the separators between an item's own blocks are what a nested list
    // would otherwise inherit, pushing it a line away from its parent.
    const compact = list.loose === true ? body : body.filter((line) => line !== "");

    // "150000." alone lexes as an empty item: the marker is then all the model
    // wrote, so it is shown, and as text rather than dimmed.
    if (compact.length === 0) lines.push(theme.text(`${marker}${box}`.trimEnd()));

    compact.forEach((line, position) => {
      if (position === 0) {
        lines.push(`${theme.dim(marker)}${box === "" ? "" : theme.dim(box)}${line}`);
      } else {
        // An indented blank line is trailing whitespace, which shows up as a
        // stray smudge in a terminal and as a diff in a snapshot.
        lines.push(line === "" ? "" : `${indent}${line}`);
      }
    });
  });

  return lines;
}

interface TableCells {
  readonly header: readonly string[];
  readonly rows: readonly (readonly string[])[];
}

function cellsOf(table: Tokens.Table): TableCells {
  const header = table.header.map((cell) => plain(cell.tokens));
  // Every row as wide as the header, so a short one cannot shift its cells left.
  const rows = table.rows.map((row) => header.map((_, column) => plain(row[column]?.tokens)));
  return { header, rows };
}

function tableBlock(table: Tokens.Table, theme: Theme): TableBlock {
  const cells = cellsOf(table);
  // A frame asks once per row at the same width, so the last layout is kept.
  let fitted: { width: number; rows: string[][] } | undefined;
  return {
    kind: "table",
    rows: layoutTable(cells, Infinity, theme).map((lines) => lines[0] ?? ""),
    fit(width) {
      if (fitted?.width !== width) fitted = { width, rows: layoutTable(cells, width, theme) };
      return fitted.rows;
    },
  };
}

/** `" │ "` between two cells, which every row pays for out of its width. */
const CELL_GAP = 3;
/** The least a column is given, even when every word in it is shorter. */
const MIN_COLUMN = 3;
/** The most one word may claim as a column's minimum: a path or a URL wraps instead. */
const WORD_CLAIM = 20;

/**
 * A table's rows as the lines each takes at `width` (§8.1): header, rule, then
 * the data, one group per row, so a host can tell which lines are which row.
 *
 * Columns get what they need when it fits. When it does not, each keeps at
 * least its longest word and the rest is shared by how much more each wants —
 * the pi and gemini-cli layout — and cells wrap inside their column. When not
 * even the longest words fit, the rows become records.
 */
function layoutTable(cells: TableCells, width: number, theme: Theme): string[][] {
  const { header, rows } = cells;
  const count = header.length;
  if (count === 0) return [];

  const widths = columnWidths([header, ...rows], width);
  if (widths === undefined) return records(cells, width, theme);

  const rule = theme.dim(widths.map((size) => "─".repeat(size)).join("─┼─"));
  const draw = (row: readonly string[], paint: Paint): string[] => {
    const wrapped = row.map((cell, column) => wrapCell(cell, widths[column] ?? 0));
    const height = Math.max(1, ...wrapped.map((lines) => lines.length));
    return Array.from({ length: height }, (_, at) =>
      wrapped
        .map((lines, column) => {
          const text = lines[at] ?? "";
          // The last column is not padded: trailing spaces are invisible until
          // somebody selects the line, and then they are the only thing selected.
          return paint(column === count - 1 ? text : padTo(text, widths[column] ?? 0));
        })
        .join(theme.dim(" │ ")),
    );
  };

  const body = rows.map((row) => draw(row, theme.text));
  // Rows that wrap run into each other unless something marks where one ends.
  if (body.some((lines) => lines.length > 1)) {
    for (const lines of body.slice(0, -1)) lines.push(rule);
  }
  return [draw(header, theme.bold), [rule], ...body];
}

function columnWidths(table: readonly (readonly string[])[], width: number): number[] | undefined {
  const count = table[0]?.length ?? 0;
  const widest = (measure: (cell: string) => number): number[] =>
    Array.from({ length: count }, (_, column) =>
      Math.max(0, ...table.map((row) => measure(row[column] ?? ""))),
    );

  const natural = widest(stringWidth);
  const room = width - CELL_GAP * (count - 1);
  if (sum(natural) <= room) return natural;

  // A column holds at least its longest word — capped, so a path or a URL wraps
  // inside its column rather than claiming the table.
  const words = widest((cell) => Math.max(0, ...cell.split(/\s+/).map((word) => stringWidth(word))));
  const floor = natural.map((size, column) =>
    Math.min(size, Math.max(MIN_COLUMN, Math.min(WORD_CLAIM, words[column] ?? 0))),
  );
  // Short of that, cells break mid-word — "Użyteczno" over "ść" — and a record
  // reads better than a column of fragments. Codex falls back at the same point.
  if (sum(floor) > room) return undefined;
  return share(floor, natural, room);
}

/** From `from` toward `to`, the room left over split by how much each still wants. */
function share(from: readonly number[], to: readonly number[], room: number): number[] {
  const want = to.map((size, column) => size - (from[column] ?? 0));
  const total = sum(want);
  const spare = room - sum(from);
  const widths = from.map((size, column) =>
    total === 0 ? size : size + Math.floor(((want[column] ?? 0) * spare) / total),
  );
  // What the rounding left, a column at a time, to the ones still short.
  let left = room - sum(widths);
  while (left > 0 && widths.some((size, column) => size < (to[column] ?? 0))) {
    for (let column = 0; column < widths.length && left > 0; column += 1) {
      if ((widths[column] ?? 0) >= (to[column] ?? 0)) continue;
      widths[column] = (widths[column] ?? 0) + 1;
      left -= 1;
    }
  }
  return widths;
}

/**
 * Too narrow for columns: each row as a record, the header over its value, the
 * way Codex and Claude Code fall back. The decision is one threshold, the
 * longest words; Claude Code also weighs how tall the wrapped rows would get,
 * and people ask to switch its fallback off (#82950).
 */
function records(cells: TableCells, width: number, theme: Theme): string[][] {
  const { header, rows } = cells;
  const room = Math.max(1, width);
  if (rows.length === 0) return [wrapCell(header.join(" │ "), room).map(theme.bold), []];

  const rule = theme.dim("─".repeat(Math.min(room, 40)));
  const body = rows.map((row, index) => [
    ...row.flatMap((value, column) => [
      ...((header[column] ?? "") === "" ? [] : wrapCell(`${header[column]}:`, room).map(theme.bold)),
      ...wrapCell(value, Math.max(1, room - 2)).map((line) => `  ${theme.text(line)}`),
    ]),
    ...(index < rows.length - 1 ? [rule] : []),
  ]);
  // The header and the rule have no lines of their own here.
  return [[], [], ...body];
}

function wrapCell(text: string, width: number): string[] {
  if (text === "" || !Number.isFinite(width)) return [text];
  return wrapAnsi(text, Math.max(1, width), { hard: true, trim: true }).split("\n");
}

function padTo(text: string, width: number): string {
  return `${text}${" ".repeat(Math.max(0, width - stringWidth(text)))}`;
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

/** Table cells are laid out by width, so they are measured before they are painted. */
function plain(tokens: readonly Token[] | undefined): string {
  if (tokens === undefined) return "";
  return tokens
    .map((token) => {
      const nested = (token as { tokens?: Token[] }).tokens;
      if (nested !== undefined && token.type !== "codespan") return plain(nested);
      return (token as { text?: string }).text ?? (token as { raw?: string }).raw ?? "";
    })
    .join("");
}

interface Span {
  text: string;
  paint: Paint;
}

/**
 * Inline markup as painted pieces rather than one painted string.
 *
 * Wrapping a string that already carries escape codes means either measuring
 * around them or splitting one in half. Worse, a line break inside a styled run
 * relies on the terminal keeping its SGR state across lines — which it does,
 * and which Ink does not, because every line there is its own `<Text>`. Pieces
 * survive both.
 */
function inlineSpans(tokens: readonly Token[] | undefined, theme: Theme, paint: Paint): Span[] {
  if (tokens === undefined) return [];
  const spans: Span[] = [];
  const compose = (outer: Paint, inner: Paint): Paint => (text) => outer(inner(text));

  for (const token of tokens) {
    switch (token.type) {
      case "strong":
        spans.push(...inlineSpans((token as Tokens.Strong).tokens, theme, compose(paint, theme.bold)));
        break;
      case "em":
        spans.push(...inlineSpans((token as Tokens.Em).tokens, theme, compose(paint, theme.italic)));
        break;
      case "del":
        spans.push(...inlineSpans((token as Tokens.Del).tokens, theme, compose(paint, theme.strike)));
        break;
      case "codespan":
        spans.push({ text: (token as Tokens.Codespan).text, paint: theme.code });
        break;
      case "link": {
        const link = token as Tokens.Link;
        spans.push({ text: link.text, paint: theme.link });
        // The href only when it says something the text does not — otherwise
        // every bare URL would be printed twice.
        if (link.href !== link.text) spans.push({ text: ` (${link.href})`, paint: theme.dim });
        break;
      }
      case "image": {
        const image = token as Tokens.Image;
        spans.push({ text: `[image: ${image.text || image.href}]`, paint: theme.dim });
        break;
      }
      case "br":
        spans.push({ text: "\n", paint });
        break;
      case "html":
        spans.push({ text: (token as Tokens.HTML).raw, paint: theme.dim });
        break;
      default: {
        const nested = (token as { tokens?: Token[] }).tokens;
        if (nested !== undefined && nested.length > 0) {
          spans.push(...inlineSpans(nested, theme, paint));
          break;
        }
        spans.push({ text: (token as { text?: string }).text ?? "", paint });
      }
    }
  }

  return spans;
}

interface Chunk {
  text: string;
  paint: Paint;
  kind: "word" | "space" | "break";
}

function chunksOf(spans: readonly Span[]): Chunk[] {
  const chunks: Chunk[] = [];
  for (const span of spans) {
    for (const piece of span.text.split(/(\s+)/)) {
      if (piece === "") continue;
      if (/^\s+$/.test(piece)) {
        chunks.push({ text: " ", paint: span.paint, kind: piece.includes("\n") ? "break" : "space" });
      } else {
        chunks.push({ text: piece, paint: span.paint, kind: "word" });
      }
    }
  }
  return chunks;
}

/** Greedy fill, measured on the text and painted per piece. */
function wrap(spans: readonly Span[], width: number): string[] {
  const chunks = chunksOf(spans);
  if (chunks.length === 0) return [];

  const lines: string[] = [];
  let current = "";
  let length = 0;
  let spaced = false;

  const flush = (): void => {
    lines.push(current);
    current = "";
    length = 0;
    spaced = false;
  };

  for (const chunk of chunks) {
    if (chunk.kind === "break") {
      flush();
      continue;
    }
    if (chunk.kind === "space") {
      if (length > 0) spaced = true;
      continue;
    }

    const cost = (spaced ? 1 : 0) + chunk.text.length;
    if (width > 0 && length > 0 && length + cost > width) flush();

    if (spaced && length > 0) {
      current += " ";
      length += 1;
    }
    current += chunk.paint(chunk.text);
    length += chunk.text.length;
    spaced = false;
  }

  if (length > 0 || lines.length === 0) lines.push(current);
  return lines;
}
