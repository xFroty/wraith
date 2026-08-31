import type { Paint, Theme } from "./theme";

/**
 * Syntax colouring for fenced code blocks (§8.1).
 *
 * A seam with a small implementation behind it, not a dependency. `highlight.js`
 * would bring megabytes into a binary that already weighs eighty, in exchange
 * for a distinction — is this word a keyword — that a terminal renders as one of
 * four colours. What actually makes code readable at a glance is comments,
 * strings and numbers standing apart from everything else, and that is a lexer
 * of about a hundred lines.
 *
 * The seam is the point: `HighlightFn` is an option everywhere it is used, so a
 * host that wants a real grammar can pass one, and a host that wants none can
 * pass a function that paints nothing.
 */

export type HighlightFn = (code: string, lang: string | undefined, theme: Theme) => string[];

interface Language {
  keywords: readonly string[];
  lineComment: readonly string[];
  blockComment?: readonly [string, string];
  quotes: readonly string[];
}

const C_LIKE_QUOTES = ['"', "'", "`"] as const;

const JS_KEYWORDS = [
  "as", "async", "await", "break", "case", "catch", "class", "const", "continue", "declare",
  "default", "delete", "do", "else", "enum", "export", "extends", "false", "finally", "for",
  "from", "function", "if", "implements", "import", "in", "instanceof", "interface", "let",
  "new", "null", "of", "readonly", "return", "satisfies", "static", "super", "switch", "this",
  "throw", "true", "try", "type", "typeof", "undefined", "var", "void", "while", "yield",
];

const LANGUAGES: Record<string, Language> = {
  ts: { keywords: JS_KEYWORDS, lineComment: ["//"], blockComment: ["/*", "*/"], quotes: C_LIKE_QUOTES },
  json: { keywords: ["true", "false", "null"], lineComment: [], quotes: ['"'] },
  py: {
    keywords: [
      "and", "as", "assert", "async", "await", "break", "class", "continue", "def", "del",
      "elif", "else", "except", "False", "finally", "for", "from", "global", "if", "import",
      "in", "is", "lambda", "None", "nonlocal", "not", "or", "pass", "raise", "return", "True",
      "try", "while", "with", "yield",
    ],
    lineComment: ["#"],
    quotes: ['"', "'"],
  },
  sh: {
    keywords: [
      "case", "do", "done", "elif", "else", "esac", "export", "fi", "for", "function", "if",
      "in", "local", "return", "then", "until", "while",
    ],
    lineComment: ["#"],
    quotes: ['"', "'"],
  },
  rust: {
    keywords: [
      "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else", "enum",
      "false", "fn", "for", "if", "impl", "in", "let", "loop", "match", "mod", "move", "mut",
      "pub", "ref", "return", "self", "static", "struct", "super", "trait", "true", "type",
      "unsafe", "use", "where", "while",
    ],
    lineComment: ["//"],
    blockComment: ["/*", "*/"],
    quotes: ['"'],
  },
  go: {
    keywords: [
      "break", "case", "chan", "const", "continue", "default", "defer", "else", "fallthrough",
      "false", "for", "func", "go", "goto", "if", "import", "interface", "map", "nil",
      "package", "range", "return", "select", "struct", "switch", "true", "type", "var",
    ],
    lineComment: ["//"],
    blockComment: ["/*", "*/"],
    quotes: ['"', "`"],
  },
};

/** What nothing else claims: strings, numbers and `#`/`//` comments, and no keywords. */
const GENERIC: Language = { keywords: [], lineComment: ["#", "//"], quotes: ['"', "'"] };

const ALIASES: Record<string, string> = {
  javascript: "ts", js: "ts", jsx: "ts", mjs: "ts", cjs: "ts",
  typescript: "ts", tsx: "ts",
  python: "py",
  bash: "sh", shell: "sh", zsh: "sh", console: "sh",
  golang: "go",
  jsonc: "json",
};

function languageFor(lang: string | undefined): Language {
  if (lang === undefined) return GENERIC;
  const key = lang.trim().toLowerCase().split(/[\s:]/)[0] ?? "";
  return LANGUAGES[ALIASES[key] ?? key] ?? GENERIC;
}

const IDENTIFIER_START = /[A-Za-z_$]/;
const IDENTIFIER_PART = /[A-Za-z0-9_$]/;

/**
 * One line at a time, because a code block is rendered as lines and a lexer
 * that spans them would have to hand back where it stopped. The cost is that an
 * unterminated block comment or a template literal loses its colour at the line
 * break — a wrong colour on one line, never wrong text.
 */
export const highlight: HighlightFn = (code, lang, theme) => {
  const language = languageFor(lang);
  return code.split("\n").map((line) => highlightLine(line, language, theme));
};

function highlightLine(line: string, language: Language, theme: Theme): string {
  let out = "";
  let index = 0;
  // Everything that is not a keyword, a string, a number or a comment is
  // ordinary code and gets the terminal's own colour. Buffering the run matters
  // for more than looks: painting each bracket and space on its own turns one
  // line of code into a line that is mostly escape sequences.
  let plain = "";

  const flush = (): void => {
    if (plain === "") return;
    out += theme.text(plain);
    plain = "";
  };

  const paint = (paintFn: Paint, length: number): void => {
    flush();
    out += paintFn(line.slice(index, index + length));
    index += length;
  };

  const keep = (length: number): void => {
    plain += line.slice(index, index + length);
    index += length;
  };

  while (index < line.length) {
    const rest = line.slice(index);

    const comment = language.lineComment.find((marker) => rest.startsWith(marker));
    if (comment !== undefined) {
      paint(theme.dim, rest.length);
      continue;
    }

    if (language.blockComment !== undefined && rest.startsWith(language.blockComment[0])) {
      const end = rest.indexOf(language.blockComment[1], language.blockComment[0].length);
      paint(theme.dim, end === -1 ? rest.length : end + language.blockComment[1].length);
      continue;
    }

    const quote = language.quotes.find((mark) => rest.startsWith(mark));
    if (quote !== undefined) {
      paint(theme.string, stringLength(rest, quote));
      continue;
    }

    const character = rest[0] ?? "";

    if (/[0-9]/.test(character)) {
      paint(theme.number, (/^[0-9][0-9_a-fA-FxXoObB.]*/.exec(rest)?.[0] ?? character).length);
      continue;
    }

    if (IDENTIFIER_START.test(character)) {
      let length = 1;
      while (length < rest.length && IDENTIFIER_PART.test(rest[length] ?? "")) length += 1;
      if (language.keywords.includes(rest.slice(0, length))) paint(theme.keyword, length);
      else keep(length);
      continue;
    }

    keep(1);
  }

  flush();
  return out;
}

/** Through the closing mark, or to the end of the line when it never comes. */
function stringLength(rest: string, quote: string): number {
  let cursor = quote.length;
  while (cursor < rest.length) {
    if (rest[cursor] === "\\") {
      cursor += 2;
      continue;
    }
    if (rest.startsWith(quote, cursor)) return cursor + quote.length;
    cursor += 1;
  }
  return rest.length;
}

/** The seam's off switch: structure without colour, for a theme that has none. */
export const noHighlight: HighlightFn = (code, _lang, theme) =>
  code.split("\n").map((line) => theme.text(line));
