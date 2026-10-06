import { describe, expect, test } from "bun:test";
import { toolContext } from "@wraith-ai/testing";
import { AgentError } from "../../../src/errors";
import {
  type WebSearch,
  type WebSearchResult,
  createWebSearchTool,
} from "../../../src/tools/web/search";
import { webToolSource, webTools } from "../../../src/tools/web/source";

/** L1 — §7.4: `web_search` over a backend that is a plain function. No server, no network. */

const context = toolContext({ cwd: process.cwd() });

const page = (index: number, text = `passage ${String(index)}`): WebSearchResult => ({
  title: `Page ${String(index)}`,
  url: `https://docs.test/${String(index)}`,
  text,
});

interface SearchOutput {
  query: string;
  results: WebSearchResult[];
  notice?: string;
}

function tool(backend: WebSearch) {
  const built = createWebSearchTool(backend);
  return {
    built,
    run: (input: Record<string, unknown>, ctx = context) =>
      built.execute(input, ctx) as Promise<SearchOutput>,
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

describe("web_search", () => {
  test("is a network tool described by its query", () => {
    const { built } = tool(async () => []);
    expect(built.danger).toBe("network");
    expect(built.describe({ query: "bun compile" })).toBe("bun compile");
    // No address is claimed: a rule for a domain must not match a search.
    expect(built.resources({ query: "bun compile" })).toEqual({});
  });

  test("asks the backend for five results unless told otherwise", async () => {
    const asked: number[] = [];
    const { run } = tool(async (_query, options) => {
      asked.push(options.limit);
      return [];
    });

    await run({ query: "a" });
    await run({ query: "a", limit: 8 });

    expect(asked).toEqual([5, 8]);
  });

  test("returns what the backend found, as an object", async () => {
    const { run, built } = tool(async () => [
      { ...page(1), published: "2026-01-02" },
      page(2),
    ]);

    const output = await run({ query: "bun compile" });

    expect(output).toEqual({
      query: "bun compile",
      results: [
        { title: "Page 1", url: "https://docs.test/1", published: "2026-01-02", text: "passage 1" },
        { title: "Page 2", url: "https://docs.test/2", text: "passage 2" },
      ],
    });
    expect(built.describeResult(output)).toBe("2 results");
  });

  /** Exa sends 3–4 thousand characters a result, and ignores a limit on them. */
  test("cuts each result's text, whatever the backend sent", async () => {
    const { run } = tool(async () => [page(1, "x".repeat(4_000)), page(2, "short")]);

    const { results } = await run({ query: "a" });

    expect(results[0]?.text).toHaveLength(1_501);
    expect(results[0]?.text.endsWith("…")).toBe(true);
    expect(results[1]?.text).toBe("short");
  });

  /** The ceiling has to hold for a backend that returns more than it was asked for. */
  test("never returns more results than the limit", async () => {
    const { run } = tool(async () => Array.from({ length: 30 }, (_, index) => page(index)));

    expect((await run({ query: "a" })).results).toHaveLength(5);
    expect((await run({ query: "a", limit: 2 })).results).toHaveLength(2);
  });

  test("the whole answer stays small enough to read in one go", async () => {
    const { run } = tool(async () =>
      Array.from({ length: 10 }, (_, index) => ({
        ...page(index, "y".repeat(10_000)),
        title: "t".repeat(1_000),
      })),
    );

    const output = await run({ query: "a", limit: 10 });

    expect(JSON.stringify(output).length).toBeLessThan(20_000);
  });

  test("nothing found is said in words", async () => {
    const { run, built } = tool(async () => []);

    const output = await run({ query: "zzz" });

    expect(output.results).toEqual([]);
    expect(output.notice).toContain("Nothing matched");
    expect(built.describeResult(output)).toBe("0 results");
  });

  test("more than ten results cannot be asked for", () => {
    const { built } = tool(async () => []);
    expect(() => built.parseInput({ query: "a", limit: 11 })).toThrow();
    expect(() => built.parseInput({ query: "" })).toThrow();
  });

  test("a backend's own error reaches the model unchanged", async () => {
    const { run } = tool(async () => {
      throw new AgentError("tool/failed", "The free search quota for this address is used up.");
    });

    expect((await failure(run({ query: "a" }))).message).toBe(
      "The free search quota for this address is used up.",
    );
  });

  test("any other failure becomes a tool error that says what happened", async () => {
    const { run } = tool(async () => {
      throw new Error("socket hang up");
    });

    const error = await failure(run({ query: "a" }));

    expect(error.code).toBe("tool/failed");
    expect(error.message).toBe("The search failed: socket hang up");
  });

  test("cancelling reaches the backend", async () => {
    const controller = new AbortController();
    const { run } = tool(
      (_query, options) =>
        new Promise((_resolve, reject) => {
          options.signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );

    const pending = failure(run({ query: "a" }, toolContext({ cwd: process.cwd(), signal: controller.signal })));
    controller.abort();

    // Not a timeout and not a tool failure: the registry answers for a cancelled call.
    expect((await pending).message).toBe("aborted");
  });
});

describe("webToolSource", () => {
  const names = async (source: ReturnType<typeof webToolSource>): Promise<string[]> =>
    (await source.list()).map((entry) => entry.name);

  test("is a source of its own, with both tools", async () => {
    const source = webToolSource();
    expect(source.id).toBe("web");
    expect(source.namespace).toBeUndefined();
    expect(await names(source)).toEqual(["web_fetch", "web_search"]);
  });

  test("search can be left out", async () => {
    expect(await names(webToolSource({ search: false }))).toEqual(["web_fetch"]);
  });

  test("a host's own search replaces the default one", async () => {
    const asked: string[] = [];
    const source = webToolSource({
      search: async (query) => {
        asked.push(query);
        return [page(1)];
      },
    });
    const search = (await source.list()).find((entry) => entry.name === "web_search");

    const output = (await search?.execute({ query: "mine" }, context)) as SearchOutput;

    expect(asked).toEqual(["mine"]);
    expect(output.results[0]?.url).toBe("https://docs.test/1");
  });

  test("the unconfigured set names both tools, for describing stored calls", () => {
    expect(webTools.map((entry) => entry.name)).toEqual(["web_fetch", "web_search"]);
  });
});
