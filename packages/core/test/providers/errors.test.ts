import { APICallError } from "ai";
import { describe, expect, test } from "bun:test";
import { isAgentError } from "../../src/errors";
import { findRejectedParameter, mapProviderError } from "../../src/providers/errors";

/**
 * This mapper is what makes a capability catalogue optional: when a provider
 * refuses a setting, the user must read which setting, not a raw 400.
 */

const context = { providerName: "openrouter", modelId: "anthropic/claude-opus-5" };

function apiError(statusCode: number, responseBody: string): APICallError {
  return new APICallError({
    message: `Provider returned ${statusCode}`,
    url: "https://openrouter.ai/api/v1/chat/completions",
    requestBodyValues: {},
    statusCode,
    responseBody,
  });
}

describe("findRejectedParameter", () => {
  test("names the parameter mentioned by the provider", () => {
    expect(findRejectedParameter('{"error":"temperature is not supported"}')).toBe("temperature");
    expect(findRejectedParameter("Unsupported field: top_p")).toBe("top_p");
  });

  test("prefers the more specific name when both appear", () => {
    expect(findRejectedParameter("reasoning_effort must be one of ...")).toBe("reasoning_effort");
  });

  test("is case insensitive", () => {
    expect(findRejectedParameter("Invalid TEMPERATURE value")).toBe("temperature");
  });

  test("returns nothing when no known parameter is mentioned", () => {
    expect(findRejectedParameter("something else went wrong")).toBeUndefined();
  });
});

describe("mapProviderError", () => {
  test("a rejected setting becomes an actionable error naming it", () => {
    const mapped = mapProviderError(
      apiError(400, '{"error":{"message":"temperature is not supported for this model"}}'),
      context,
    );

    expect(isAgentError(mapped)).toBe(true);
    if (!isAgentError(mapped)) return;
    expect(mapped.code).toBe("provider/unsupported-parameter");
    expect(mapped.details.parameter).toBe("temperature");
    expect(mapped.details.model).toBe("anthropic/claude-opus-5");
    expect(mapped.message).toContain("providerOptions");
  });

  test("a 400 without a recognisable parameter still becomes an AgentError", () => {
    const mapped = mapProviderError(apiError(400, "malformed request"), context);
    expect(isAgentError(mapped) && mapped.code).toBe("provider/request-failed");
  });

  test("401 and 403 point at the key", () => {
    for (const status of [401, 403]) {
      const mapped = mapProviderError(apiError(status, "no"), context);
      expect(isAgentError(mapped) && mapped.code).toBe("provider/unauthorized");
    }
  });

  test("429 is reported as rate limiting", () => {
    const mapped = mapProviderError(apiError(429, "slow down"), context);
    expect(isAgentError(mapped) && mapped.code).toBe("provider/rate-limited");
  });

  test("the original error is kept as the cause", () => {
    const original = apiError(500, "boom");
    const mapped = mapProviderError(original, context);
    expect(isAgentError(mapped) && mapped.cause).toBe(original);
  });

  test("errors that are not provider failures pass through untouched", () => {
    const unrelated = new TypeError("bug in our code");
    expect(mapProviderError(unrelated, context)).toBe(unrelated);
  });
});
