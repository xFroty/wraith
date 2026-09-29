import { describe, expect, test } from "bun:test";
import { capabilitiesFromTable, configSchema } from "@wraith-ai/core";
import { modelOptions } from "../src/model-options";

/** What the `/model` search offers (§5.9.1). */

describe("modelOptions", () => {
  const config = configSchema.parse({
    providers: { openrouter: { type: "openrouter" }, ollama: { type: "openai-compatible", baseURL: "http://x" } },
    models: { careful: { model: "openrouter:vendor/big", reasoning: "high" } },
  });

  const capabilities = capabilitiesFromTable({
    openrouter: {
      "vendor/big": { name: "Big", contextLimit: 200_000, reasoningEfforts: ["low", "high"], releaseDate: "2026-01-01" },
      "vendor/retired": { status: "deprecated" },
      "vendor/no-tools": { supportsToolCall: false },
    },
  });

  test("profiles first, then the catalog of each configured provider", () => {
    expect(modelOptions(config, capabilities).map((option) => option.ref)).toEqual([
      "careful",
      "openrouter:vendor/big",
    ]);
  });

  test("a row carries what the catalog knows", () => {
    expect(modelOptions(config, capabilities)[1]).toMatchObject({
      name: "Big",
      contextLimit: 200_000,
      efforts: ["low", "high"],
      releaseDate: "2026-01-01",
    });
  });
});
