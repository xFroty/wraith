import TurndownService from "turndown";

/**
 * A page as markdown, for a model that reads it (§7.4).
 *
 * A library, like every agent we compared: turndown parses with its own DOM, so
 * this runs on Node as well as Bun (§1.7). Measured on seven pages: 0.2–1.4 MB
 * of HTML comes out as 27–56 KB with every code block intact.
 */

/** Page furniture, not content. The list crush removes. */
const NOISE = new Set([
  "SCRIPT",
  "STYLE",
  "NAV",
  "HEADER",
  "FOOTER",
  "ASIDE",
  "NOSCRIPT",
  "IFRAME",
  "SVG",
  "META",
  "LINK",
]);

const INVISIBLE = /[​-‍﻿]/g;

export interface ConvertedPage {
  /** The document's `<title>`, when it has one. */
  title?: string;
  markdown: string;
}

function oneLine(text: string): string {
  return text.replace(INVISIBLE, "").replace(/\s+/g, " ").trim();
}

/** Where a link leads, in full — a relative one is no use outside its page. */
function target(href: string, baseUrl: string | undefined): string | undefined {
  try {
    const url = new URL(href, baseUrl);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

function tableOf(node: Node): Element | undefined {
  for (let parent = node.parentNode; parent; parent = parent.parentNode) {
    if (parent.nodeName === "TABLE") return parent as Element;
  }
  return undefined;
}

/**
 * The header row of a table of data. A table without one is layout — an old
 * page in a grid, an infobox — and drawing that as a table makes it worse. So
 * does one holding code blocks: a cell is one line, and code is not.
 */
function findHeaderRow(table: Element): Element | undefined {
  // turndown's DOM answers `undefined` for no match, where the standard says `null`.
  const first = table.querySelector("tr") ?? undefined;
  const code = table.querySelector("pre") ?? undefined;
  if (first === undefined || code !== undefined) return undefined;
  const cells = Array.from(first.children);
  const heading =
    first.parentElement?.nodeName === "THEAD" ||
    (cells.length > 0 && cells.every((cell) => cell.nodeName === "TH"));
  return heading ? first : undefined;
}

/** `language-ts` on the block or on the `<code>` inside it, which is the convention. */
function languageOf(pre: Element): string {
  const classes = `${pre.getAttribute("class") ?? ""} ${pre.firstElementChild?.getAttribute("class") ?? ""}`;
  return /(?:^|\s)lang(?:uage)?-([\w+#.-]+)/.exec(classes)?.[1] ?? "";
}

export function htmlToMarkdown(html: string, baseUrl?: string): ConvertedPage {
  let title: string | undefined;

  // Asked once per cell, so remembered per table.
  const headers = new Map<Element, Element | undefined>();
  const headerRow = (table: Element | undefined): Element | undefined => {
    if (table === undefined) return undefined;
    if (!headers.has(table)) headers.set(table, findHeaderRow(table));
    return headers.get(table);
  };

  const service = new TurndownService({
    headingStyle: "atx",
    hr: "---",
    bulletListMarker: "-",
    codeBlockStyle: "fenced",
    emDelimiter: "*",
  });

  // `nodeName` is upper case in HTML and as written inside an <svg>.
  service.remove((node) => NOISE.has(node.nodeName.toUpperCase()));

  service.addRule("title", {
    // Upper case means the document's own: an <svg> has titles too, in lower case.
    filter: (node) => node.nodeName === "TITLE",
    replacement: (content) => {
      title ??= oneLine(content);
      return "";
    },
  });

  // Images are outside what this tool returns, and their addresses are only noise.
  service.addRule("image", { filter: "img", replacement: () => "" });

  service.addRule("link", {
    filter: (node) => node.nodeName === "A" && node.getAttribute("href") !== null,
    replacement: (content, node) => {
      const text = oneLine(content);
      const href = (node as Element).getAttribute("href") ?? "";
      // A heading's own anchor: the text stays, the "#" marker beside it goes.
      if (href.startsWith("#")) return text === "#" ? "" : text;
      if (text === "") return "";
      const url = target(href, baseUrl);
      return url === undefined ? text : `[${text}](${url})`;
    },
  });

  // Headings wrapping a block element came out as "##" on a line of its own.
  service.addRule("heading", {
    filter: ["h1", "h2", "h3", "h4", "h5", "h6"],
    replacement: (content, node) => {
      const text = oneLine(content);
      return text === "" ? "" : `\n\n${"#".repeat(Number(node.nodeName.charAt(1)))} ${text}\n\n`;
    },
  });

  // Every <pre>, not only <pre><code>: GitHub, Wikipedia and Sphinx leave the
  // <code> out, and their code then came back escaped (`say\_after`) as prose.
  service.addRule("pre", {
    filter: "pre",
    replacement: (_content, node) => {
      const code = (node.textContent ?? "").replace(/^\n+|\s+$/g, "");
      if (code === "") return "";
      let fence = "```";
      while (code.includes(fence)) fence += "`";
      return `\n\n${fence}${languageOf(node as Element)}\n${code}\n${fence}\n\n`;
    },
  });

  // Tables are not in turndown itself, and an options table came back as one
  // cell per paragraph. Three rules, for tables of data only.
  service.addRule("tableCell", {
    filter: (node) =>
      (node.nodeName === "TD" || node.nodeName === "TH") && headerRow(tableOf(node)) !== undefined,
    replacement: (content) => ` ${oneLine(content).replace(/\|/g, "\\|")} |`,
  });
  service.addRule("tableRow", {
    filter: (node) => node.nodeName === "TR" && headerRow(tableOf(node)) !== undefined,
    replacement: (content, node) => {
      const row = `|${content}\n`;
      if (headerRow(tableOf(node)) !== node) return row;
      return `${row}|${" --- |".repeat((node as Element).children.length)}\n`;
    },
  });
  service.addRule("tableSection", {
    // Otherwise each is a block, and a blank line between head and body ends the table.
    filter: (node) =>
      ["THEAD", "TBODY", "TFOOT"].includes(node.nodeName) && headerRow(tableOf(node)) !== undefined,
    replacement: (content) => content,
  });

  const markdown = service
    .turndown(html)
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { markdown, ...(title === undefined || title === "" ? {} : { title }) };
}
