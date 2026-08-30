import { describe, expect, test } from "bun:test";
import { USAGE_KEYS, addUsage, type Usage } from "../../src/events/types";

/**
 * L1 — the arithmetic every total in the product goes through.
 *
 * `costSource` is the reason this file exists: it rides inside `Usage` and is
 * the one field there that must not be summed, so the assertions below are
 * about what `addUsage` refuses to do as much as what it does (§5.16.1).
 */

describe("addUsage", () => {
  test("sums every counter and leaves absent ones absent", () => {
    const total = addUsage(
      { inputTokens: 10, noCacheTokens: 4, cacheReadTokens: 6 },
      { inputTokens: 20, noCacheTokens: 20, outputTokens: 5 },
    );

    expect(total).toEqual({
      inputTokens: 30,
      noCacheTokens: 24,
      cacheReadTokens: 6,
      outputTokens: 5,
    });
    expect("totalTokens" in total).toBe(false);
  });

  test("carries the new counters, so a bill survives a round trip", () => {
    expect(USAGE_KEYS).toContain("noCacheTokens");
    expect(USAGE_KEYS).toContain("costMicros");
    // Not a counter: summed, two invoices would read "providerprovider".
    expect(USAGE_KEYS as readonly string[]).not.toContain("costSource");
  });

  test("adds costs and keeps the source when both sides agree", () => {
    const total = addUsage(
      { costMicros: 1_200, costSource: "provider" },
      { costMicros: 300, costSource: "provider" },
    );
    expect(total).toEqual({ costMicros: 1_500, costSource: "provider" });
  });

  test("an invoice plus a guess is a guess", () => {
    const total = addUsage(
      { costMicros: 1_000, costSource: "provider" },
      { costMicros: 1_000, costSource: "estimate" },
    );
    expect(total.costSource).toBe("estimate");
  });

  test("the empty accumulator is not a source", () => {
    // The loop starts from `{}`, so a rule that treated absence as the weakest
    // source would make every running total an estimate for ever.
    const first = addUsage({}, { costMicros: 500, costSource: "provider" });
    expect(first).toEqual({ costMicros: 500, costSource: "provider" });

    const nothing: Usage = addUsage({}, {});
    expect(nothing.costSource).toBeUndefined();
  });

  test("a turn with no price at all does not stamp a source on the total", () => {
    const total = addUsage({ costMicros: 700, costSource: "estimate" }, { inputTokens: 12 });
    expect(total).toEqual({ costMicros: 700, costSource: "estimate", inputTokens: 12 });
  });
});
