import { describe, expect, test } from "bun:test";
import { AgentError, isAgentError, serializeError } from "../src/errors";

describe("AgentError", () => {
  test("carries a stable code and defaults details to an object", () => {
    const error = new AgentError("config/invalid", "bad config");
    expect(error.code).toBe("config/invalid");
    expect(error.details).toEqual({});
    expect(error.name).toBe("AgentError");
    expect(error).toBeInstanceOf(Error);
  });

  test("keeps the cause for debugging", () => {
    const cause = new Error("root cause");
    const error = new AgentError("config/unreadable", "wrapped", { cause });
    expect(error.cause).toBe(cause);
  });

  test("isAgentError narrows only our errors", () => {
    expect(isAgentError(new AgentError("config/invalid", "x"))).toBe(true);
    expect(isAgentError(new Error("x"))).toBe(false);
    expect(isAgentError("x")).toBe(false);
    expect(isAgentError(null)).toBe(false);
  });
});

describe("serializeError", () => {
  test("keeps the code and details of an AgentError", () => {
    const serialized = serializeError(
      new AgentError("model/unknown-alias", "nope", { details: { requested: "turbo" } }),
    );
    expect(serialized).toEqual({
      code: "model/unknown-alias",
      message: "nope",
      details: { requested: "turbo" },
    });
  });

  test("maps a foreign error to the unknown code", () => {
    expect(serializeError(new TypeError("boom"))).toEqual({
      code: "unknown",
      message: "boom",
      details: {},
    });
  });

  test("survives a thrown non-error", () => {
    expect(serializeError("just a string")).toEqual({
      code: "unknown",
      message: "just a string",
      details: {},
    });
  });

  test("the result is JSON-serialisable, as events require", () => {
    const serialized = serializeError(new AgentError("config/invalid", "x"));
    expect(JSON.parse(JSON.stringify(serialized))).toEqual(serialized);
  });
});
