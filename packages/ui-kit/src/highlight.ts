import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import markdown from "highlight.js/lib/languages/markdown";
import php from "highlight.js/lib/languages/php";
import powershell from "highlight.js/lib/languages/powershell";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import scss from "highlight.js/lib/languages/scss";
import shell from "highlight.js/lib/languages/shell";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import type { Paint, Theme } from "./theme";

/**
 * Syntax colouring, for code blocks and diffs (§8.1).
 *
 * `highlight.js` with a hand-picked list of languages rather than the whole
 * package: the engine is 76 KB and each language a few more, while the full set
 * is the megabytes an earlier version of this file cited to justify a lexer of
 * its own. The seam stays: a host that wants another engine, or none, passes its
 * own `HighlightFn`.
 */

export type HighlightFn = (code: string, lang: string | undefined, theme: Theme) => string[];

const LANGUAGES = {
  bash, c, cpp, csharp, css, diff, dockerfile, go, ini, java, javascript, json, kotlin,
  markdown, php, powershell, python, ruby, rust, scss, shell, sql, swift, typescript, xml,
  yaml,
};

let registered = false;

// On first use rather than on import: registering is ~7 ms, and a start that
// never shows code — `--version`, `doctor` — should not pay it.
function engine(): typeof hljs {
  if (!registered) {
    for (const [name, language] of Object.entries(LANGUAGES)) hljs.registerLanguage(name, language);
    registered = true;
  }
  return hljs;
}

/**
 * A language by any of its names: a code block's tag (`ts`, `html`) or a file
 * extension (`tsx`, `ps1`, `toml`) — `highlight.js` aliases cover both.
 */
export function languageFor(name: string | undefined): string | undefined {
  const key = name?.trim().toLowerCase().split(/[\s:{]/)[0];
  if (key === undefined || key === "") return undefined;
  return engine().getLanguage(key) === undefined ? undefined : key;
}

/** `src/app.tsx` → `tsx`; `Dockerfile` has no extension and is its own name. */
export function languageForPath(path: string): string | undefined {
  const base = path.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  return languageFor(dot === -1 ? base : base.slice(dot + 1));
}

/**
 * An unknown language, or none, is plain text: guessing with `highlightAuto`
 * misreads short fragments, and a wrong colour reads as a wrong claim about
 * the code.
 */
export const highlight: HighlightFn = (code, lang, theme) => {
  const language = languageFor(lang);
  if (language === undefined) return noHighlight(code, lang, theme);
  const html = engine().highlight(code, { language, ignoreIllegals: true }).value;
  return htmlToLines(html, theme);
};

/** The seam's off switch: structure without colour, for a theme that has none. */
export const noHighlight: HighlightFn = (code, _lang, theme) =>
  code.split("\n").map((line) => theme.text(line));

/** The colour each `hljs-*` class takes. A class not listed inherits its parent's. */
function paintFor(scope: string, theme: Theme): Paint | undefined {
  switch (scope) {
    case "keyword":
    case "built_in":
    case "type":
    case "selector-pseudo":
      return theme.keyword;
    case "string":
    case "regexp":
    case "symbol":
    case "char":
    case "selector-attr":
      return theme.string;
    case "number":
    case "literal":
      return theme.number;
    case "comment":
    case "quote":
    case "doctag":
    case "meta":
      return theme.dim;
    case "title":
    case "section":
      return theme.title;
    case "tag":
    case "name":
    case "selector-tag":
    case "selector-id":
    case "selector-class":
      return theme.tag;
    case "attr":
    case "attribute":
    case "property":
    case "variable":
    case "template-variable":
      return theme.attr;
    default:
      return undefined;
  }
}

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#x27;": "'",
  "&#39;": "'",
};

/**
 * `highlight.js` answers in HTML for a browser; a terminal wants escapes. One
 * pass with a stack of paints: a span pushes its colour, its end pops it, text
 * takes the colour on top. Each line closes and reopens its colour, because the
 * transcript wraps, scrolls and selects lines one at a time (§8.3.2).
 */
function htmlToLines(html: string, theme: Theme): string[] {
  const lines: string[] = [];
  const stack: Paint[] = [];
  let line = "";
  // Painting each character on its own turns a line into mostly escapes.
  let run = "";

  const flush = (): void => {
    if (run === "") return;
    line += (stack[stack.length - 1] ?? theme.text)(run);
    run = "";
  };

  let index = 0;
  while (index < html.length) {
    if (html.startsWith("<span", index)) {
      flush();
      const end = html.indexOf(">", index);
      const scope = /class="hljs-([\w-]+)/.exec(html.slice(index, end))?.[1];
      const inherited = stack[stack.length - 1] ?? theme.text;
      stack.push((scope === undefined ? undefined : paintFor(scope, theme)) ?? inherited);
      index = end + 1;
    } else if (html.startsWith("</span>", index)) {
      flush();
      stack.pop();
      index += "</span>".length;
    } else if (html[index] === "\n") {
      flush();
      lines.push(line);
      line = "";
      index += 1;
    } else if (html[index] === "&") {
      const end = html.indexOf(";", index);
      const entity = end === -1 ? undefined : html.slice(index, end + 1);
      run += (entity === undefined ? undefined : ENTITIES[entity]) ?? "&";
      index = entity === undefined || ENTITIES[entity] === undefined ? index + 1 : end + 1;
    } else {
      run += html[index];
      index += 1;
    }
  }

  flush();
  lines.push(line);
  return lines;
}
