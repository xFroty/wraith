import { z } from "zod";
import { AgentError } from "../../errors";
import type { WebSearch, WebSearchResult } from "./search";

/**
 * Exa's hosted endpoint as a search backend (§7.4).
 *
 * One POST carrying a JSON-RPC `tools/call`, with no MCP client around it. It
 * works without a key, on a quota counted per address; a key lifts that.
 */

export const EXA_ENDPOINT = "https://mcp.exa.ai/mcp";

export interface ExaSearchOptions {
  /** Sent as a header, never in the address: addresses end up in logs (§9). */
  apiKey?: string;
  /**
   * What a user of this application does to store a key, added to the message
   * about the free quota running out — the core does not know the command.
   */
  keyHint?: string;
  /** Injected in tests, so nothing there leaves the machine. */
  fetch?: typeof globalThis.fetch;
  endpoint?: string;
}

const envelopeSchema = z.object({
  result: z
    .object({
      content: z.array(z.object({ text: z.string().optional() })).default([]),
      isError: z.boolean().optional(),
    })
    .optional(),
  error: z.object({ message: z.string().optional() }).optional(),
});

type Envelope = z.infer<typeof envelopeSchema>;

/** The answer comes as an event stream from Exa and as bare JSON from others like it. */
function readEnvelope(body: string): Envelope | undefined {
  const candidates = body.trimStart().startsWith("{")
    ? [body]
    : body
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice("data:".length));

  for (const candidate of candidates) {
    try {
      const parsed = envelopeSchema.safeParse(JSON.parse(candidate));
      if (parsed.success && (parsed.data.result !== undefined || parsed.data.error !== undefined)) {
        return parsed.data;
      }
    } catch {
      // A keep-alive or a partial line; the next one may be the answer.
    }
  }
  return undefined;
}

const BLOCK = /^Title: (.*)\nURL: (\S+)\n(?:Published: (.*)\n)?(?:Author: .*\n)?(?:Highlights:\n?)?([\s\S]*)$/;

/** Results arrive as one text: `Title:` / `URL:` / … blocks with `---` between them. */
export function parseExaResults(text: string): WebSearchResult[] {
  return text
    .split(/\n+---\n+(?=Title: )/)
    .flatMap((block): WebSearchResult[] => {
      const match = BLOCK.exec(block.trim());
      if (match === null) return [];
      const [, title = "", url = "", published, body = ""] = match;
      return [
        {
          title: title.trim(),
          url,
          ...(published === undefined || published.trim() === "N/A" ? {} : { published: published.trim() }),
          text: body.trim(),
        },
      ];
    });
}

export function exaSearch(options: ExaSearchOptions = {}): WebSearch {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const endpoint = options.endpoint ?? EXA_ENDPOINT;
  const hasKey = options.apiKey !== undefined && options.apiKey !== "";

  /** Written for the model: it has to stop, and say what lifts the limit. */
  const rateLimited = (retryAfter: string | null): AgentError => {
    const wait = retryAfter === null ? "" : ` (the service says to wait ${retryAfter} s)`;
    const hint = options.keyHint === undefined ? "" : ` — ${options.keyHint}`;
    return new AgentError(
      "tool/failed",
      hasKey
        ? `The search service is rate-limiting this key${wait}. Do not retry right away.`
        : `The free search quota for this address is used up${wait}. Do not retry: tell the user ` +
          `that an Exa API key lifts the limit${hint}.`,
      { details: { status: 429 } },
    );
  };

  return async (query, { limit, signal }) => {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(hasKey ? { Authorization: `Bearer ${options.apiKey ?? ""}` } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "web_search_exa",
          // `objective` became required in their schema; the query is the goal.
          arguments: { query, objective: query, numResults: limit },
        },
      }),
      signal,
    });

    if (response.status === 429) {
      await response.body?.cancel();
      throw rateLimited(response.headers.get("retry-after"));
    }

    if (!response.ok) {
      await response.body?.cancel();
      const rejected = hasKey && (response.status === 401 || response.status === 403);
      throw new AgentError(
        "tool/failed",
        rejected
          ? `The search service did not accept the Exa API key (${String(response.status)}).`
          : `The search service answered ${String(response.status)}.`,
        { details: { status: response.status } },
      );
    }

    const envelope = readEnvelope(await response.text());
    const text = (envelope?.result?.content ?? []).map((part) => part.text ?? "").join("\n");

    if (envelope === undefined || envelope.error !== undefined || envelope.result?.isError === true) {
      const said = envelope?.error?.message ?? (text === "" ? "an answer that could not be read" : text);
      // Their second limit answers 200 with an error inside, and advice about
      // an MCP address that means nothing here.
      if (/rate limit/i.test(said)) throw rateLimited(null);
      throw new AgentError("tool/failed", `The search service refused the search: ${said}`, {
        details: { query },
      });
    }

    const results = parseExaResults(text);
    // Their format changing must be an error here, not a search that finds nothing.
    if (results.length === 0 && text.trim() !== "" && !/^No (?:search )?results found/i.test(text.trim())) {
      throw new AgentError(
        "tool/failed",
        "The search service answered in a format this version does not read.",
        { details: { query } },
      );
    }
    return results;
  };
}
