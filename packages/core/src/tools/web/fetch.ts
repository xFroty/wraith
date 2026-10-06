import { Buffer } from "node:buffer";
import { z } from "zod";
import { APP_NAME } from "../../app";
import { AgentError } from "../../errors";
import { CORE_VERSION } from "../../version";
import { defineTool } from "../define";
import { formatBytes, openSpill } from "../spill";
import { assertPublicHost, systemLookup, type HostLookup } from "./address";
import { htmlToMarkdown } from "./html";

/**
 * One page, fetched here and handed to the model as markdown (§7.4).
 *
 * No model in between: cleaning the HTML is what makes a page small, and a
 * summary would paraphrase the signatures a coding agent needs word for word.
 */

const MAX_DOWNLOAD_BYTES = 5 * 1024 * 1024;
/** What comes back directly — the same as one `read_file` call returns (§7.3). */
const RETURN_LIMIT_BYTES = 50 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;
const MAX_REDIRECTS = 5;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const BINARY_PROBE_BYTES = 8_192;

/** Markdown first: servers that negotiate answer with it and nothing needs converting. */
const ACCEPT =
  "text/markdown;q=1.0, text/x-markdown;q=0.9, text/plain;q=0.8, text/html;q=0.7, */*;q=0.1";

const BINARY_TYPES = /^(?:image|audio|video|font)\/|^application\/(?:pdf|zip|gzip|x-tar|wasm)$/;

export interface WebFetchOptions {
  /** Injected in tests, so nothing there leaves the machine. */
  fetch?: typeof globalThis.fetch;
  /** Injected for the same reason. */
  lookup?: HostLookup;
  /** How the tool introduces itself. Its own name by default, never a browser's. */
  userAgent?: string;
}

interface WebFetchOutput {
  /** The address that answered, after redirects on the same host. */
  url: string;
  title?: string;
  contentType: string;
  content: string;
  /** Size of the whole page as converted, of which `content` may be the start. */
  bytes: number;
  truncated: boolean;
  /** The whole page, when it was too long to return and there was somewhere to keep it. */
  outputPath?: string;
  notice?: string;
  /** Set instead of content when the address leads to another host. */
  redirect?: string;
}

type Landing = { response: Response; url: URL } | { redirect: URL };

function parseAddress(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new AgentError(
      "tool/invalid-input",
      `"${raw}" is not a full address — it has to start with https://.`,
      { details: { url: raw } },
    );
  }
  if (url.protocol === "http:") url.protocol = "https:";
  if (url.protocol !== "https:") {
    throw new AgentError("tool/invalid-input", "Only http and https addresses can be fetched.", {
      details: { url: raw },
    });
  }
  // `https://docs.rs@evil.com/` reads as docs.rs and goes to evil.com.
  if (url.username !== "" || url.password !== "") {
    throw new AgentError(
      "tool/invalid-input",
      `That address goes to ${url.hostname}; the part before "@" is a user name. Give the address without it.`,
      { details: { url: raw } },
    );
  }
  url.hash = "";
  return url;
}

/** `example.com` and `www.example.com` are one site; anything else is another. */
function sameSite(next: URL, start: URL): boolean {
  const bare = (host: string): string => host.replace(/^www\./, "");
  return (
    next.protocol === "https:" &&
    next.username === "" &&
    next.port === start.port &&
    bare(next.hostname) === bare(start.hostname)
  );
}

async function readBody(response: Response, url: URL): Promise<Buffer> {
  const tooLarge = (): AgentError =>
    new AgentError(
      "tool/too-large",
      `${url.href} is larger than ${formatBytes(MAX_DOWNLOAD_BYTES)}, which is more than web_fetch downloads.`,
      { details: { url: url.href } },
    );

  if (Number(response.headers.get("content-length") ?? "0") > MAX_DOWNLOAD_BYTES) {
    await response.body?.cancel();
    throw tooLarge();
  }

  const reader = response.body?.getReader();
  if (reader === undefined) return Buffer.alloc(0);

  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    // The header is optional and can lie, so the count is kept here too.
    if (total > MAX_DOWNLOAD_BYTES) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

function decode(body: Buffer, contentType: string): string {
  const declared =
    /charset\s*=\s*"?([\w.:-]+)/i.exec(contentType)?.[1] ??
    // An old page says it only in its own <meta>.
    /<meta[^>]+charset\s*=\s*["']?([\w.:-]+)/i.exec(body.subarray(0, 2_048).toString("latin1"))?.[1];

  if (declared !== undefined && !/^utf-?8$/i.test(declared)) {
    try {
      return new TextDecoder(declared).decode(body);
    } catch {
      // A label this runtime does not know reads as UTF-8, which is the likeliest truth.
    }
  }
  return new TextDecoder().decode(body);
}

function formatJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

/** The start of a text, cut on a line so the file's line numbers carry on from it. */
function headOf(text: string): { head: string; lines: number | undefined } {
  const cut = new TextDecoder().decode(Buffer.from(text, "utf8").subarray(0, RETURN_LIMIT_BYTES));
  const newline = cut.lastIndexOf("\n");
  // One endless line: there is no line to cut on, only a character.
  if (newline <= 0) return { head: cut.replace(/�+$/, ""), lines: undefined };
  const head = cut.slice(0, newline);
  return { head, lines: head.split("\n").length };
}

function cutNotice(lines: number | undefined, bytes: number, path: string | undefined): string {
  const shown = lines === undefined ? `the first ${formatBytes(RETURN_LIMIT_BYTES)}` : `the first ${String(lines)} lines`;
  if (path === undefined) {
    return `Only ${shown} of ${formatBytes(bytes)} are shown; the rest was not kept.`;
  }
  const next =
    lines === undefined
      ? "it is one long line, so use bash on it (head -c, tail -c, cut, jq)"
      : `read on with read_file from offset=${String(lines + 1)}, or search it with grep`;
  return `Only ${shown} are shown. The whole page (${formatBytes(bytes)}) is saved at ${path} — ${next}.`;
}

function reason(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function createWebFetchTool(options: WebFetchOptions = {}) {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const lookup = options.lookup ?? systemLookup;
  const headers = {
    Accept: ACCEPT,
    "User-Agent": options.userAgent ?? `${APP_NAME}/${CORE_VERSION}`,
  };

  /** Goes as far as the first answer that is not a redirect on the same site. */
  const follow = async (start: URL, signal: AbortSignal): Promise<Landing> => {
    let url = start;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      // Every hop, not only the first: a redirect is how a public page points inward.
      await assertPublicHost(url, lookup);
      const response = await fetchImpl(url, { headers, redirect: "manual", signal });

      const location = REDIRECTS.has(response.status) ? response.headers.get("location") : null;
      if (location === null) return { response, url };
      await response.body?.cancel();

      let next: URL;
      try {
        next = new URL(location, url);
      } catch {
        throw new AgentError("tool/failed", `${url.href} redirects to "${location}", which is not an address.`, {
          details: { url: url.href },
        });
      }
      if (next.protocol === "http:") next.protocol = "https:";
      next.hash = "";

      // Another host is another decision, and it is the caller's to make (§7.4).
      if (!sameSite(next, start)) return { redirect: next };
      url = next;
    }

    throw new AgentError(
      "tool/failed",
      `${start.href} redirects more than ${String(MAX_REDIRECTS)} times.`,
      { details: { url: start.href } },
    );
  };

  return defineTool({
    name: "web_fetch",
    description:
      "Fetch one public web page and return it as markdown: HTML is cleaned and converted, " +
      "JSON is formatted, markdown and plain text come back as they are. Use it for " +
      "documentation and other pages whose address you know. It cannot reach localhost or " +
      "private networks (use bash with curl there), runs no JavaScript, and does not read " +
      `images or PDFs. Up to ${String(RETURN_LIMIT_BYTES / 1024)} KB comes back directly; a longer page is ` +
      "saved to a file and `notice` says where, so read on with read_file or grep. If the " +
      "address redirects to another host nothing is fetched and `redirect` holds the new " +
      "address — fetch that one if it is what you want.",
    danger: "network",
    inputSchema: z.object({
      url: z.string().min(1).describe("Full address of the page. http is upgraded to https."),
      timeout_ms: z
        .number()
        .int()
        .min(1_000)
        .max(MAX_TIMEOUT_MS)
        .optional()
        .describe("How long to wait for the server, 30000 by default."),
    }),
    resources: (input) => ({ url: input.url }),
    describe: (input) => input.url,
    execute: async (input, context): Promise<WebFetchOutput> => {
      const start = parseAddress(input.url);
      const timeoutMs = input.timeout_ms ?? DEFAULT_TIMEOUT_MS;
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = AbortSignal.any([context.signal, timeout]);

      let landing: Landing;
      let body: Buffer;
      try {
        landing = await follow(start, signal);

        if ("redirect" in landing) {
          const to = landing.redirect.href;
          return {
            url: start.href,
            contentType: "",
            content: "",
            bytes: 0,
            truncated: false,
            redirect: to,
            notice: `${start.href} redirects to another host and was not followed. Fetch ${to} if that is the page you want.`,
          };
        }

        const { response, url } = landing;
        if (!response.ok) {
          await response.body?.cancel();
          const blocked =
            response.headers.get("cf-mitigated") === "challenge"
              ? " The site turns automated clients away; retrying will not help."
              : response.status === 429
                ? " The site is rate-limiting; do not retry right away."
                : "";
          // HTTP/2 has no reason phrase, so the number often stands alone.
          const status = `${String(response.status)} ${response.statusText}`.trim();
          throw new AgentError("tool/failed", `${url.href} answered ${status}.${blocked}`, {
            details: { url: url.href, status: response.status },
          });
        }

        body = await readBody(response, url);
      } catch (error) {
        if (error instanceof AgentError) throw error;
        if (timeout.aborted) {
          throw new AgentError(
            "tool/timeout",
            `${start.host} did not answer within ${String(timeoutMs)} ms.`,
            { details: { url: start.href } },
          );
        }
        // Cancelled by the user: the registry already answers for that.
        if (context.signal.aborted) throw error;
        throw new AgentError("tool/failed", `Could not fetch ${start.href}: ${reason(error)}`, {
          cause: error,
          details: { url: start.href },
        });
      }

      const { response, url } = landing;
      const contentType = response.headers.get("content-type") ?? "";
      const mime = (contentType.split(";")[0] ?? "").trim().toLowerCase();

      if (BINARY_TYPES.test(mime) || body.subarray(0, BINARY_PROBE_BYTES).includes(0)) {
        throw new AgentError(
          "tool/binary-file",
          `${url.href} is ${mime === "" ? "binary data" : mime}, which web_fetch does not read.`,
          { details: { url: url.href, contentType: mime } },
        );
      }

      const text = decode(body, contentType);
      let content = text;
      let title: string | undefined;

      const isHtml =
        mime === "text/html" ||
        mime === "application/xhtml+xml" ||
        (mime === "" && /^\s*<(?:!doctype html|html)[\s>]/i.test(text.slice(0, 256)));

      if (isHtml) {
        const page = htmlToMarkdown(text, url.href);
        content = page.markdown;
        title = page.title;
      } else if (
        mime === "application/json" ||
        mime.endsWith("+json") ||
        // Asked for text first, a registry answers with JSON under `text/plain`.
        ((mime === "text/plain" || mime === "") && /^\s*[[{]/.test(text))
      ) {
        content = formatJson(text);
      }

      const bytes = Buffer.byteLength(content, "utf8");
      const output: WebFetchOutput = {
        url: url.href,
        ...(title === undefined ? {} : { title }),
        contentType: mime,
        content,
        bytes,
        truncated: false,
      };

      if (isHtml && content === "") {
        // The usual reason, and one the model cannot see from an empty string.
        output.notice =
          "The page has no readable text — most likely it is drawn by JavaScript, which web_fetch does not run.";
        return output;
      }

      if (bytes <= RETURN_LIMIT_BYTES) return output;

      // The whole page goes to the file, so its line numbers carry on from the part shown.
      const spill = openSpill(context, "web_fetch");
      spill?.write(content);
      const saved = spill?.close();
      const { head, lines } = headOf(content);

      output.content = head;
      output.truncated = true;
      if (saved !== undefined) output.outputPath = saved.path;
      output.notice = cutNotice(lines, bytes, saved?.path);
      return output;
    },
    describeResult: (output) => {
      if (output.redirect !== undefined) return "redirects to another host";
      const size = formatBytes(output.bytes);
      if (!output.truncated) return size;
      return `${size}, start shown${output.outputPath === undefined ? "" : ", saved to a file"}`;
    },
  });
}

/** The default instance, for listings and for describing stored calls. */
export const webFetchTool = createWebFetchTool();
