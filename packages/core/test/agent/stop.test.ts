import { describe, expect, test } from "bun:test";
import { anyOf, hasToolCall, isStepCount, isTokenCount } from "../../src/agent/stop";

/**
 * Stop conditions are ours rather than the SDK's, which is the point: they are
 * testable without a model.
 */

const state = (overrides: Partial<Parameters<ReturnType<typeof isStepCount>>[0]> = {}) => ({
  step: 0,
  toolCalls: [] as readonly string[],
  usage: {},
  ...overrides,
});

describe("isStepCount", () => {
  test("stops once the budget is reached, not before", () => {
    const condition = isStepCount(3);
    expect(condition(state({ step: 2 }))).toBe(false);
    expect(condition(state({ step: 3 }))).toBe(true);
    expect(condition(state({ step: 4 }))).toBe(true);
  });
});

describe("hasToolCall", () => {
  test("stops when the model calls a terminal tool", () => {
    const condition = hasToolCall("finish", "submit");
    expect(condition(state({ toolCalls: ["read_file"] }))).toBe(false);
    expect(condition(state({ toolCalls: ["read_file", "finish"] }))).toBe(true);
  });

  test("does not stop on an empty step", () => {
    expect(hasToolCall("finish")(state())).toBe(false);
  });
});

describe("isTokenCount", () => {
  test("stops once the token budget is spent", () => {
    const condition = isTokenCount(100);
    expect(condition(state({ usage: { totalTokens: 99 } }))).toBe(false);
    expect(condition(state({ usage: { totalTokens: 100 } }))).toBe(true);
  });

  test("treats unknown usage as nothing spent", () => {
    expect(isTokenCount(100)(state())).toBe(false);
  });
});

describe("anyOf", () => {
  test("stops as soon as one condition does", () => {
    const condition = anyOf(isStepCount(10), hasToolCall("finish"));
    expect(condition(state({ step: 1 }))).toBe(false);
    expect(condition(state({ step: 1, toolCalls: ["finish"] }))).toBe(true);
    expect(condition(state({ step: 10 }))).toBe(true);
  });

  test("with no conditions it never stops", () => {
    expect(anyOf()(state({ step: 1000 }))).toBe(false);
  });
});
