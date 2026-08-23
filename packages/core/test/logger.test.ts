import { describe, expect, test } from "bun:test";
import { type LogLevel, noopLogger, withLevel } from "../src/logger";

function recorder() {
  const calls: string[] = [];
  return {
    calls,
    logger: {
      error: (message: string) => calls.push(`error:${message}`),
      warn: (message: string) => calls.push(`warn:${message}`),
      info: (message: string) => calls.push(`info:${message}`),
      debug: (message: string) => calls.push(`debug:${message}`),
    },
  };
}

function emitAll(level: LogLevel): string[] {
  const { calls, logger } = recorder();
  const gated = withLevel(logger, level);
  gated.error("e");
  gated.warn("w");
  gated.info("i");
  gated.debug("d");
  return calls;
}

describe("withLevel", () => {
  test("silent drops everything", () => {
    expect(emitAll("silent")).toEqual([]);
  });

  test("each level admits itself and everything more severe", () => {
    expect(emitAll("error")).toEqual(["error:e"]);
    expect(emitAll("warn")).toEqual(["error:e", "warn:w"]);
    expect(emitAll("info")).toEqual(["error:e", "warn:w", "info:i"]);
    expect(emitAll("debug")).toEqual(["error:e", "warn:w", "info:i", "debug:d"]);
  });

  test("fields are passed through untouched", () => {
    const seen: unknown[] = [];
    const gated = withLevel(
      { ...noopLogger, info: (_message, fields) => seen.push(fields) },
      "debug",
    );
    gated.info("hello", { runId: "abc" });
    expect(seen).toEqual([{ runId: "abc" }]);
  });

  test("noopLogger swallows calls without throwing", () => {
    expect(() => noopLogger.error("boom", { detail: 1 })).not.toThrow();
  });
});
