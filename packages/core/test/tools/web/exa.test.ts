import { afterEach, describe, expect, test } from "bun:test";
import type { AgentError } from "../../../src/errors";
import { type ExaSearchOptions, exaSearch, parseExaResults } from "../../../src/tools/web/exa";
import { type FakeWeb, type Page, type Seen, fakeWeb } from "./fake-web";

/**
 * L3 — §7.4: the Exa backend against a local server that answers the way theirs
 * does. The texts and the framing below are copied from a real answer
 * (2026-10-05); the rate-limit shapes are from their server's source.
 */

let web: FakeWeb | undefined;

afterEach(async () => {
  await web?.close();
  web = undefined;
});

const FIRST =
  "Title: property assets | Bun module | Bun\n" +
  "URL: https://bun.com/reference/bun/CompileBuildOptions/assets\n" +
  "Published: N/A\nAuthor: N/A\nHighlights:\n" +
  "assets?: string []\n\nFiles or directories to embed into the executable.";

const SECOND =
  "Title: Single-file executable\n" +
  "URL: https://bun.com/docs/bundler/executables.md\n" +
  "Published: 2025-03-01T00:00:00.000Z\nAuthor: Bun\nHighlights:\n" +
  "Bun's bundler implements a `--compile` flag ...\n...\n## Embed assets\n\n---\n\nA rule inside the text is not a new result.";

const ANSWER = `${FIRST}\n\n---\n\n${SECOND}`;

const sse = (payload: unknown): Page => ({
  headers: { "content-type": "text/event-stream" },
  body: `event: message\ndata: ${JSON.stringify(payload)}\n\n`,
});

const result = (text: string, extra: Record<string, unknown> = {}): unknown => ({
  result: { content: [{ type: "text", text, _meta: { searchTime: 3409.9 } }], ...extra },
  jsonrpc: "2.0",
  id: 1,
});

async function backend(page: Page | ((seen: Seen) => Page), options: ExaSearchOptions = {}) {
  const started = await fakeWeb({ "mcp.exa.ai/mcp": page });
  web = started;
  const search = exaSearch({ fetch: started.fetch, ...options });
  return {
    seen: started.seen,
    run: (query = "bun compile embed assets", limit = 3) =>
      search(query, { limit, signal: new AbortController().signal }),
  };
}

async function failure(run: Promise<unknown>): Promise<AgentError> {
  try {
    await run;
  } catch (error) {
    return error as AgentError;
  }
  throw new Error("expected the search to fail");
}

describe("parseExaResults", () => {
  test("splits the text into results and drops what the service did not know", () => {
    expect(parseExaResults(ANSWER)).toEqual([
      {
        title: "property assets | Bun module | Bun",
        url: "https://bun.com/reference/bun/CompileBuildOptions/assets",
        text: "assets?: string []\n\nFiles or directories to embed into the executable.",
      },
      {
        title: "Single-file executable",
        url: "https://bun.com/docs/bundler/executables.md",
        published: "2025-03-01T00:00:00.000Z",
        text: "Bun's bundler implements a `--compile` flag ...\n...\n## Embed assets\n\n---\n\nA rule inside the text is not a new result.",
      },
    ]);
  });

  test("text that is not in that shape gives no results", () => {
    expect(parseExaResults("Something else entirely.")).toEqual([]);
  });
});

describe("exaSearch", () => {
  test("sends one tools/call and reads the event stream that comes back", async () => {
    const { run, seen } = await backend(sse(result(ANSWER)));

    const results = await run("bun compile embed assets", 3);

    expect(results.map((entry) => entry.url)).toEqual([
      "https://bun.com/reference/bun/CompileBuildOptions/assets",
      "https://bun.com/docs/bundler/executables.md",
    ]);

    expect(seen).toHaveLength(1);
    expect(seen[0]?.method).toBe("POST");
    expect(seen[0]?.headers["content-type"]).toBe("application/json");
    expect(seen[0]?.headers.accept).toBe("application/json, text/event-stream");
    expect(JSON.parse(seen[0]?.body ?? "")).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "web_search_exa",
        // `objective` is required by their schema since 2026-10; the query is the goal.
        arguments: { query: "bun compile embed assets", objective: "bun compile embed assets", numResults: 3 },
      },
    });
  });

  /** Other endpoints of the same kind answer with bare JSON; both must read. */
  test("reads a plain JSON answer as well", async () => {
    const { run } = await backend({
      headers: { "content-type": "application/json" },
      body: JSON.stringify(result(FIRST)),
    });

    expect((await run()).map((entry) => entry.title)).toEqual(["property assets | Bun module | Bun"]);
  });

  test("without a key no Authorization header is sent", async () => {
    const { run, seen } = await backend(sse(result(ANSWER)));
    await run();
    expect(seen[0]?.headers.authorization).toBeUndefined();
  });

  /** An address ends up in logs; a header does not (§9). */
  test("the key travels as a header and never in the address", async () => {
    const { run, seen } = await backend(sse(result(ANSWER)), { apiKey: "exa-secret-key" });

    await run();

    expect(seen[0]?.headers.authorization).toBe("Bearer exa-secret-key");
    expect(seen[0]?.path).toBe("/mcp");
  });

  test("an empty search is no results, not an error", async () => {
    const { run } = await backend(sse(result("No search results found. Please try a different query.")));
    expect(await run()).toEqual([]);
  });

  /** A format change must be loud: a search that quietly finds nothing looks like it works. */
  test("an answer in a shape it does not know is an error", async () => {
    const { run } = await backend(sse(result("1. Some page — https://x.test\n2. Another — https://y.test")));

    const error = await failure(run());

    expect(error.code).toBe("tool/failed");
    expect(error.message).toContain("format this version does not read");
  });

  describe("rate limits", () => {
    const limited: Page = {
      status: 429,
      headers: { "content-type": "application/json", "retry-after": "17" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        error: { code: -32000, message: "You've hit Exa's free MCP rate limit. …update Exa MCP URL…" },
        id: null,
      }),
    };

    test("the free quota running out tells the model to stop and what lifts it", async () => {
      const { run } = await backend(limited, { keyHint: 'run "wraith key set exa"' });

      const error = await failure(run());

      expect(error.code).toBe("tool/failed");
      expect(error.message).toContain("Do not retry");
      expect(error.message).toContain("wait 17 s");
      expect(error.message).toContain('an Exa API key lifts the limit — run "wraith key set exa"');
      // Their advice is about an MCP address, which means nothing in this application.
      expect(error.message).not.toContain("MCP");
    });

    test("without a hint the message still ends as a sentence", async () => {
      const { run } = await backend(limited);
      expect((await failure(run())).message).toEndWith("an Exa API key lifts the limit.");
    });

    test("with a key it is the key that is limited, and nobody is told to get one", async () => {
      const { run } = await backend(limited, { apiKey: "exa-secret-key", keyHint: 'run "wraith key set exa"' });

      const error = await failure(run());

      expect(error.message).toContain("rate-limiting this key");
      expect(error.message).not.toContain("key set");
      expect(error.message).not.toContain("exa-secret-key");
    });

    /** Their second limiter answers 200 with the error inside the result. */
    test("a limit reported inside a successful answer is the same error", async () => {
      const { run } = await backend(
        sse(result("You've hit Exa's free MCP rate limit. To continue using without limits, create your own Exa API key.", { isError: true })),
        { keyHint: 'run "wraith key set exa"' },
      );

      const error = await failure(run());

      expect(error.message).toContain("Do not retry");
      expect(error.message).toContain('run "wraith key set exa"');
    });
  });

  test("an error from the service is passed on in its own words", async () => {
    const { run } = await backend(sse(result("web_search_exa error (500): upstream timeout", { isError: true })));
    expect((await failure(run())).message).toContain("upstream timeout");
  });

  test("a JSON-RPC error is passed on too", async () => {
    const { run } = await backend(sse({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Invalid params" } }));
    expect((await failure(run())).message).toContain("Invalid params");
  });

  test("a key the service rejects says so, without showing it", async () => {
    const { run } = await backend({ status: 401, body: "unauthorized" }, { apiKey: "exa-secret-key" });

    const error = await failure(run());

    expect(error.message).toContain("did not accept the Exa API key");
    expect(error.message).not.toContain("exa-secret-key");
  });

  test("any other failure carries its status", async () => {
    const { run } = await backend({ status: 503, body: "down" });
    expect((await failure(run())).message).toContain("answered 503");
  });

  test("an answer with nothing readable in it is an error", async () => {
    const { run } = await backend({ headers: { "content-type": "text/event-stream" }, body: ": keep-alive\n\n" });
    expect((await failure(run())).message).toContain("could not be read");
  });
});
