import { describe, expect, test } from "bun:test";
import { parseModelCatalog } from "../../src/providers/catalog";

describe("parseModelCatalog", () => {
  test("reads the OpenRouter shape, converting per-token prices to per-million", () => {
    const models = parseModelCatalog({
      data: [
        {
          id: "anthropic/claude-opus-5",
          name: "Claude Opus 5",
          context_length: 1_000_000,
          pricing: { prompt: "0.000005", completion: "0.000025" },
        },
      ],
    });

    expect(models).toEqual([
      {
        id: "anthropic/claude-opus-5",
        name: "Claude Opus 5",
        contextLength: 1_000_000,
        inputPricePerMillion: 5,
        outputPricePerMillion: 25,
      },
    ]);
  });

  test("reads a bare OpenAI-compatible shape with no pricing", () => {
    const models = parseModelCatalog({ data: [{ id: "llama3.2" }, { id: "qwen3" }] });
    expect(models).toEqual([{ id: "llama3.2" }, { id: "qwen3" }]);
  });

  test("accepts a top-level array", () => {
    expect(parseModelCatalog([{ id: "solo" }])).toEqual([{ id: "solo" }]);
  });

  test("falls back to top_provider for the context length", () => {
    const [model] = parseModelCatalog({
      data: [{ id: "x", top_provider: { context_length: 8192 } }],
    });
    expect(model?.contextLength).toBe(8192);
  });

  test("skips entries without a usable id instead of throwing", () => {
    const models = parseModelCatalog({ data: [{ id: "" }, { name: "no id" }, null, { id: "ok" }] });
    expect(models).toEqual([{ id: "ok" }]);
  });

  test("returns an empty list for junk payloads", () => {
    expect(parseModelCatalog(null)).toEqual([]);
    expect(parseModelCatalog({ error: "unauthorised" })).toEqual([]);
    expect(parseModelCatalog("nonsense")).toEqual([]);
  });

  test("sorts by id so output is stable between calls", () => {
    const models = parseModelCatalog({ data: [{ id: "b/2" }, { id: "a/1" }] });
    expect(models.map((model) => model.id)).toEqual(["a/1", "b/2"]);
  });
});
