import { marked, type Token, type Tokens } from "marked";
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
  /** Wrap prose to this many columns. Absent or zero means no wrapping. */
  width?: number;
  theme?: Theme;
  /** Swap or switch off code colouring (§highlight.ts). */
  highlight?: HighlightFn;
}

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

export interface ProseStream {
  /** Feeds a delta and returns the lines that just became final. */
  push(delta: string): string[];
  /**
   * The block still being written, up to its last finished line. The same
   * array comes back until another line finishes, so a caller can tell by
   * identity that there is nothing new to draw.
   */
  pending(): string[];
  /** Whether some of the block has arrived but is not in `pending()` yet. */
  holding(): boolean;
  /** The rest of it, once nothing more is coming. Leaves the stream empty. */
  flush(): string[];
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
export function createProseStream(options: MarkdownOptions = {}): ProseStream {
  let buffer = "";
  // The buffer's finished lines as last seen, what of them is shown, and how
  // that renders — so a delta that lands mid-line costs a slice, not a render.
  let whole = "";
  let shown = "";
  let lines: string[] = [];

  const refresh = (): void => {
    const next = buffer.slice(0, buffer.lastIndexOf("\n") + 1);
    if (next === whole) return;
    whole = next;
    const source = showable(whole);
    if (source === shown) return;
    shown = source;
    // The whole source rather than its last block: when a boundary could not
    // be trusted, the buffer still holds blocks nobody has committed.
    lines = renderMarkdown(source, options);
  };

  return {
    push(delta) {
      const step = splitSettled(buffer + delta);
      buffer = step.rest;
      return renderTokens(step.settled, options);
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
      const rest = renderMarkdown(buffer, options);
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

export function renderMarkdown(source: string, options: MarkdownOptions = {}): string[] {
  const lines = renderTokens(marked.lexer(source), options);
  while (lines[lines.length - 1] === "") lines.pop();
  return lines;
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
      return renderTable(token as Tokens.Table, options);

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

function renderTable(table: Tokens.Table, options: MarkdownOptions): string[] {
  const theme = options.theme ?? plainTheme;
  const header = table.header.map((cell) => plain(cell.tokens));
  const rows = table.rows.map((row) => row.map((cell) => plain(cell.tokens)));

  const widths = header.map((cell, column) =>
    Math.max(cell.length, ...rows.map((row) => (row[column] ?? "").length)),
  );

  const line = (cells: readonly string[], paint: Paint): string =>
    cells
      // The last column is not padded: trailing spaces are invisible until
      // somebody selects the line, and then they are the only thing selected.
      .map((cell, column) =>
        paint(column === cells.length - 1 ? cell : cell.padEnd(widths[column] ?? 0)),
      )
      .join(theme.dim(" │ "));

  return [
    line(header, theme.bold),
    theme.dim(widths.map((size) => "─".repeat(size)).join("─┼─")),
    ...rows.map((row) => line(row, theme.text)),
  ];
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
