import { describe, expect, test } from "bun:test";
import { capabilitiesFromTable, permissiveCapabilities } from "../../src/providers/capabilities";

/**
 * The seam is deliberately dumb today. What matters is that "unknown" means
 * "allowed" — a model released yesterday must stay usable.
 */

describe("permissiveCapabilities", () => {
  test("knows nothing about any model", () => {
    expect(permissiveCapabilities.lookup("openrouter", "anthropic/claude-opus-5")).toBeNull();
    expect(permissiveCapabilities.lookup("anything", "at-all")).toBeNull();
  });
});

describe("capabilitiesFromTable", () => {
  const capabilities = capabilitiesFromTable({
    openrouter: {
      "anthropic/claude-opus-5": {
        contextLimit: 1_000_000,
        reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
        supportsTemperature: false,
      },
    },
  });

  test("returns what the table holds, including vendor-specific effort levels", () => {
    const info = capabilities.lookup("openrouter", "anthropic/claude-opus-5");
    expect(info?.reasoningEfforts).toContain("max");
    expect(info?.supportsTemperature).toBe(false);
  });

  test("an unknown model or provider is null, never an error", () => {
    expect(capabilities.lookup("openrouter", "vendor/brand-new")).toBeNull();
    expect(capabilities.lookup("ollama", "llama3.2")).toBeNull();
  });
});
