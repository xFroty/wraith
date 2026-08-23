import { describe, expect, test } from "bun:test";
import { toolResultMessage, userMessage, withUserPrompt } from "../../src/agent/messages";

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
