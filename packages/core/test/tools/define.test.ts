import { describe, expect, test } from "bun:test";
import { toolContext } from "@wraith-ai/testing";
import { z } from "zod";
import { isAgentError } from "../../src/errors";
import { defineTool } from "../../src/tools/define";

/** L1 — a tool is an ordinary async function, which is the whole point. */

const context = toolContext({ cwd: "/workspace" });

const echo = defineTool({
  name: "echo",
  description: "Echo the message back.",
  danger: "safe",
  inputSchema: z.object({ message: z.string(), times: z.number().int().default(1) }),
  execute: async (input) => ({ said: input.message.repeat(input.times) }),
});

describe("defineTool", () => {
  test("runs with no model, no mocks and no SDK", async () => {
    expect(await echo.execute({ message: "hi" }, context)).toEqual({ said: "hi" });
  });

  test("applies schema defaults before execute sees the input", async () => {
    expect(await echo.execute({ message: "ab", times: 3 }, context)).toEqual({ said: "ababab" });
  });

  test("rejects input that does not fit, naming the field", async () => {
    try {
      await echo.execute({ message: 7 }, context);
      throw new Error("expected a refusal");
    } catch (error) {
      expect(isAgentError(error) && error.code).toBe("tool/invalid-input");
      expect(isAgentError(error) && error.message).toContain("message");
    }
  });

  test("claims nothing unless it says so", () => {
    expect(echo.resources({ message: "hi" })).toEqual({});
  });

  test("describes itself from what it claims, and never repeats its own name", () => {
    const writer = defineTool({
      name: "write_thing",
      description: "Write a thing.",
      danger: "write",
      inputSchema: z.object({ path: z.string() }),
      resources: (input) => ({ paths: [input.path] }),
      execute: async () => null,
    });

    // The name belongs to whoever draws the line, so `write_thing(src/a.ts)`
    // is composed by the caller — putting it here too gives it twice (§5.4).
    expect(writer.describe({ path: "src/a.ts" })).toBe("src/a.ts");
  });

  test("a tool that claims nothing describes nothing, rather than its own name", () => {
    expect(echo.describe({ message: "hi" })).toBe("");
  });

  test("a custom description wins", () => {
    const custom = defineTool({
      name: "thing",
      description: "A thing.",
      danger: "safe",
      inputSchema: z.object({ n: z.number() }),
      describe: (input) => `${String(input.n)} times`,
      execute: async () => null,
    });

    expect(custom.describe({ n: 2 })).toBe("2 times");
  });

  test("results describe themselves only when the tool says how", () => {
    const counter = defineTool({
      name: "count",
      description: "Count.",
      danger: "safe",
      inputSchema: z.object({ n: z.number() }),
      execute: async (input) => ({ total: input.n }),
      // After `execute`, which is where the output type comes from (§5.4).
      describeResult: (output) => `${String(output.total)} found`,
    });

    expect(counter.describeResult({ total: 3 })).toBe("3 found");
    expect(echo.describeResult({ anything: true })).toBeUndefined();
  });
});
