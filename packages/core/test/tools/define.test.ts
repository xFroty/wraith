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

  test("summarises itself from what it claims", () => {
    const writer = defineTool({
      name: "write_thing",
      description: "Write a thing.",
      danger: "write",
      inputSchema: z.object({ path: z.string() }),
      resources: (input) => ({ paths: [input.path] }),
      execute: async () => null,
    });

    expect(writer.summarize({ path: "src/a.ts" })).toBe("write_thing src/a.ts");
  });

  test("a custom summary wins", () => {
    const custom = defineTool({
      name: "thing",
      description: "A thing.",
      danger: "safe",
      inputSchema: z.object({ n: z.number() }),
      summarize: (input) => `do it ${String(input.n)} times`,
      execute: async () => null,
    });

    expect(custom.summarize({ n: 2 })).toBe("do it 2 times");
  });
});
