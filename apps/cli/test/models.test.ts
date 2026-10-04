import { describe, expect, test } from "bun:test";
import { APP_NAME } from "@wraith-ai/core";
import { formatRemoteModels } from "../src/commands/models";

/**
 * What `models remote` prints. The list itself comes from the provider; what is
 * ours is how a price reads and whether the providers nobody asked about get
 * mentioned at all.
 */

describe("models remote", () => {
  test("a price is rounded, not printed as the float it arrived as", () => {
    const output = formatRemoteModels("openrouter", [
      {
        id: "rekaai/reka-flash-3",
        contextLength: 65_536,
        inputPricePerMillion: 0.09999999999999999,
        outputPricePerMillion: 0.19999999999999998,
      },
      { id: "z-ai/glm-4.7-flash", inputPricePerMillion: 0.060500000000000005, outputPricePerMillion: 0.39999999999999997 },
    ]);

    expect(output).toContain("$0.1/0.2 per 1M");
    expect(output).toContain("$0.0605/0.4 per 1M");
    expect(output).not.toContain("999");
  });

  test("a negative price is a router, not a discount", () => {
    const output = formatRemoteModels("openrouter", [
      { id: "typesafe/jev-router", inputPricePerMillion: -1_000_000, outputPricePerMillion: -1_000_000 },
    ]);

    expect(output).toContain("typesafe/jev-router  price varies");
    expect(output).not.toContain("$-");
  });

  test("free stays free, and no price stays unsaid", () => {
    const output = formatRemoteModels("local", [
      { id: "free", inputPricePerMillion: 0, outputPricePerMillion: 0 },
      { id: "unpriced" },
    ]);

    expect(output).toContain("free  $0/0 per 1M");
    expect(output.split("\n").at(-1)).toBe("  unpriced");
  });

  test("the providers nobody asked about are named last, where the eye is left", () => {
    const output = formatRemoteModels("openrouter", [{ id: "a/b" }], ["codex", "local"]);

    expect(output.split("\n").at(-1)).toBe(
      `also configured: codex, local — ${APP_NAME} models remote <provider>`,
    );
    // A provider asked for by name answers for itself alone.
    expect(formatRemoteModels("codex", [{ id: "a/b" }])).not.toContain("also configured");
  });
});
