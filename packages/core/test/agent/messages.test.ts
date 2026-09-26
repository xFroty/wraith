import { describe, expect, test } from "bun:test";
import {
  type ModelMessage,
  toolResultMessage,
  toolResultValue,
  userMessage,
  withUserPrompt,
  withoutResultsFor,
} from "../../src/agent/messages";

/**
 * L1 for the part of the conversation we assemble ourselves. A mistake here
 * does not throw — the model just starts behaving oddly — so the shapes are
 * asserted directly.
 */

describe("userMessage", () => {
  test("is a plain user turn", () => {
    expect(userMessage("hello")).toEqual({ role: "user", content: "hello" });
  });
});

describe("withUserPrompt", () => {
  test("appends without mutating the history it was given", () => {
    const history = [userMessage("first")];
    const next = withUserPrompt(history, "second");
    expect(next).toHaveLength(2);
    expect(history).toHaveLength(1);
  });
});

describe("withoutResultsFor", () => {
  const result = (toolCallId: string) => ({
    type: "tool-result" as const,
    toolCallId,
    toolName: "x",
    output: { type: "error-text" as const, value: "no" },
  });

  test("drops only the results for calls we answer ourselves", () => {
    const assistant: ModelMessage = { role: "assistant", content: "calling" };
    const reply: ModelMessage[] = [
      assistant,
      { role: "tool", content: [result("ours"), result("theirs")] },
      { role: "tool", content: [result("ours")] },
    ];

    expect(withoutResultsFor(reply, new Set(["ours"]))).toEqual([
      assistant,
      { role: "tool", content: [result("theirs")] },
    ]);
  });
});

describe("toolResultMessage", () => {
  test("carries every result of a step in one message", () => {
    const message = toolResultMessage([
      { toolCallId: "c1", toolName: "read_file", output: "contents" },
      { toolCallId: "c2", toolName: "list_dir", output: ["a", "b"] },
    ]);

    expect(message.role).toBe("tool");
    expect(message.content).toHaveLength(2);
  });

  test("pairs each result to its call and renders text as text", () => {
    const message = toolResultMessage([
      { toolCallId: "c1", toolName: "read_file", output: "contents" },
    ]);

    expect(message.content).toEqual([
      {
        type: "tool-result",
        toolCallId: "c1",
        toolName: "read_file",
        output: { type: "text", value: "contents" },
      },
    ]);
  });

  test("serialises structured output as JSON, because the model reads text", () => {
    const message = toolResultMessage([
      { toolCallId: "c1", toolName: "list_dir", output: { files: ["a"] } },
    ]);

    expect(message.content).toMatchObject([
      { output: { type: "text", value: '{"files":["a"]}' } },
    ]);
  });

  /**
   * The round trip a transcript depends on: what the loop stored has to come
   * back as what the tool returned, or anything describing it reads a wrapper
   * and answers about fields that are not there (§8.1).
   */
  test("what was stored comes back as what the tool returned", () => {
    const stored = toolResultMessage([
      { toolCallId: "c1", toolName: "write_file", output: { bytes: 5, created: true } },
    ]);
    const part = (stored.content as readonly { output: unknown }[])[0];

    expect(toolResultValue(part?.output)).toEqual({ bytes: 5, created: true });
  });

  test("a plain string comes back as itself, and an error as nothing", () => {
    expect(toolResultValue({ type: "text", value: "contents" })).toBe("contents");
    // Errors are drawn on their own line; describing one as a result would say
    // the call succeeded.
    expect(toolResultValue({ type: "error-text", value: "boom" })).toBeUndefined();
  });

  test("a failed tool becomes an error result, not a missing one", () => {
    const message = toolResultMessage([
      {
        toolCallId: "c1",
        toolName: "bash",
        error: { code: "tool/failed", message: "command timed out", details: {} },
      },
    ]);

    expect(message.content).toEqual([
      {
        type: "tool-result",
        toolCallId: "c1",
        toolName: "bash",
        output: { type: "error-text", value: "command timed out" },
      },
    ]);
  });

  test("undefined output renders as empty text rather than the word undefined", () => {
    const message = toolResultMessage([{ toolCallId: "c1", toolName: "noop" }]);
    expect(message.content).toMatchObject([{ output: { type: "text", value: "" } }]);
  });
});
