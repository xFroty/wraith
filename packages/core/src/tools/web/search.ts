import { z } from "zod";
import { AgentError } from "../../errors";
import { defineTool } from "../define";

/**
 * Web search as an ordinary tool: one request to a search service, no model on
 * the way, and the conversation's own model reads what comes back (§7.4).
 *
 * The backend is a parameter. It has to be one for the tests, which never touch
 * the network — so a host with its own search costs this file nothing.
 */

export interface WebSearchResult {
  title: string;
  url: string;
  /** When the page was published, if the service knows. */
  published?: string;
  /** The passages that matched — an excerpt, not the page. */
  text: string;
}

export type WebSearch = (
  query: string,
  options: { limit: number; signal: AbortSignal },
) => Promise<readonly WebSearchResult[]>;

const DEFAULT_RESULTS = 5;
const MAX_RESULTS = 10;
/** Exa returns 3–4 thousand characters a result; ten of those is a page nobody asked for. */
const RESULT_TEXT_CHARS = 1_500;
const TITLE_CHARS = 200;
const TIMEOUT_MS = 30_000;

interface WebSearchOutput {
  query: string;
  results: WebSearchResult[];
  notice?: string;
}

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit).trimEnd()}…`;
}

export function createWebSearchTool(search: WebSearch) {
  return defineTool({
    name: "web_search",
    description:
      "Search the web. Returns the best matching pages: title, address and the passages " +
      "that matched. Describe the page you are looking for rather than listing keywords. " +
      "Results are excerpts — use web_fetch on an address when you need the whole page. " +
      "The query goes to an external search service, so keep secrets and private code out of it.",
    danger: "network",
    inputSchema: z.object({
      query: z.string().min(1).describe("What to look for, in plain words."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(MAX_RESULTS)
        .optional()
        .describe(`How many results to return, ${String(DEFAULT_RESULTS)} by default.`),
    }),
    describe: (input) => input.query,
    execute: async (input, context): Promise<WebSearchOutput> => {
      const limit = input.limit ?? DEFAULT_RESULTS;
      const timeout = AbortSignal.timeout(TIMEOUT_MS);

      let found: readonly WebSearchResult[];
      try {
        found = await search(input.query, {
          limit,
          signal: AbortSignal.any([context.signal, timeout]),
        });
      } catch (error) {
        if (error instanceof AgentError) throw error;
        if (timeout.aborted) {
          throw new AgentError(
            "tool/timeout",
            `The search service did not answer within ${String(TIMEOUT_MS)} ms.`,
            { details: { query: input.query } },
          );
        }
        // Cancelled by the user: the registry already answers for that.
        if (context.signal.aborted) throw error;
        throw new AgentError(
          "tool/failed",
          `The search failed: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error, details: { query: input.query } },
        );
      }

      // Cut here, not in the backend: the ceiling has to hold for somebody else's too.
      const results = found.slice(0, limit).map((result) => ({
        title: clip(result.title, TITLE_CHARS),
        url: result.url,
        ...(result.published === undefined ? {} : { published: result.published }),
        text: clip(result.text, RESULT_TEXT_CHARS),
      }));

      return {
        query: input.query,
        results,
        ...(results.length === 0
          ? { notice: "Nothing matched. Describe the page differently, or with fewer details." }
          : {}),
      };
    },
    describeResult: (output) =>
      `${String(output.results.length)} ${output.results.length === 1 ? "result" : "results"}`,
  });
}
