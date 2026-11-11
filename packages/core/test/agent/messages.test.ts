import { describe, expect, test } from "bun:test";
import { pngAttachment } from "@wraith-ai/testing";
import {
  type ModelMessage,
  hostMessage,
  isHostMessage,
  isSummaryMessage,
  summaryMessage,
  toolResultMessage,
  toolResultValue,
  unansweredCalls,
  userInputOf,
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

  test("without attachments it is the same plain turn, so old logs and the cache stay as they were", () => {
    expect(userMessage({ text: "hello", attachments: [] })).toEqual({ role: "user", content: "hello" });
  });

  test("puts images first and the words after them", () => {
    const image = pngAttachment();
    expect(userMessage({ text: "what is this?", attachments: [image] })).toEqual({
      role: "user",
      content: [
        { type: "file", mediaType: "image/png", data: { type: "data", data: image.data } },
        { type: "text", text: "what is this?" },
      ],
    });
  });

  test("reads back into the prompt it was made from", () => {
    const prompt = { text: "compare [Image #1] and [Image #2]", attachments: [pngAttachment(1, 1), pngAttachment(2, 2)] };
    expect(userInputOf(userMessage(prompt))).toEqual(prompt);
    expect(userInputOf(userMessage("plain"))).toEqual({ text: "plain", attachments: [] });
  });
});

describe("a tool result with images", () => {
  const image = pngAttachment();
  const message = toolResultMessage([
    { toolCallId: "c1", toolName: "read_file", output: { path: "a.png" }, attachments: [image] },
  ]);

  test("carries them beside its text", () => {
    expect(message.content).toEqual([
      {
        type: "tool-result",
        toolCallId: "c1",
        toolName: "read_file",
        output: {
          type: "content",
          value: [
            { type: "text", text: '{"path":"a.png"}' },
            { type: "file", mediaType: "image/png", data: { type: "data", data: image.data } },
          ],
        },
      },
    ]);
  });

  test("still unwraps to the value the tool returned", () => {
    const part = (message.content as { output: unknown }[])[0];
    expect(toolResultValue(part?.output)).toEqual({ path: "a.png" });
  });
});

describe("hostMessage", () => {
  test("is a user turn that says it is not the user's", () => {
    const message = hostMessage("the build finished");

    expect(message.role).toBe("user");
    expect(message.content).toBe("the build finished");
    expect(isHostMessage(message)).toBe(true);
  });

  test("what a person typed is never taken for one", () => {
    expect(isHostMessage(userMessage("the build finished"))).toBe(false);
    // Another stamp of ours is not an origin.
    const stamped = { ...userMessage("hi"), providerOptions: { turn: { effort: "high" } } };
    expect(isHostMessage(stamped)).toBe(false);
    expect(hostMessage("x").providerOptions).toEqual({ origin: { by: "host" } });
  });

  test("the stamp counts only on a user message", () => {
    const forged = { ...hostMessage("x"), role: "assistant" } as unknown as ModelMessage;
    expect(isHostMessage(forged)).toBe(false);
  });

  test("survives a trip through the log", () => {
    const stored = JSON.parse(JSON.stringify(hostMessage("the build finished"))) as ModelMessage;
    expect(isHostMessage(stored)).toBe(true);
  });
});

describe("summaryMessage", () => {
  test("is a user turn that says a model wrote it", () => {
    const message = summaryMessage("## Goal\nShip it.");

    expect(message.role).toBe("user");
    expect(message.content).toContain("## Goal\nShip it.");
    expect(isSummaryMessage(message)).toBe(true);
  });

  test("is told apart from a host notice and from what a person typed", () => {
    expect(isHostMessage(summaryMessage("x"))).toBe(false);
    expect(isSummaryMessage(hostMessage("x"))).toBe(false);
    expect(isSummaryMessage(userMessage("[Summary of the earlier conversation]"))).toBe(false);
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

describe("unansweredCalls", () => {
  const call = (toolCallId: string) => ({
    type: "tool-call" as const,
    toolCallId,
    toolName: "read_file",
    input: {},
  });
  const result = (toolCallId: string) => ({
    type: "tool-result" as const,
    toolCallId,
    toolName: "read_file",
    output: { type: "text" as const, value: "ok" },
  });

  test("finds the calls of the last assistant turn that nothing answers", () => {
    const history: ModelMessage[] = [
      userMessage("go"),
      { role: "assistant", content: [call("a"), call("b")] },
      { role: "tool", content: [result("a")] },
    ];
    expect(unansweredCalls(history)).toEqual([{ toolCallId: "b", toolName: "read_file" }]);
  });

  test("counts a result the provider put in the assistant turn itself", () => {
    const history: ModelMessage[] = [{ role: "assistant", content: [call("a"), result("a")] }];
    expect(unansweredCalls(history)).toEqual([]);
  });

  test("finds nothing once the history moved on past the assistant turn", () => {
    const history: ModelMessage[] = [
      { role: "assistant", content: [call("a")] },
      { role: "tool", content: [result("a")] },
      { role: "assistant", content: "done" },
      userMessage("thanks"),
    ];
    expect(unansweredCalls(history)).toEqual([]);
    expect(unansweredCalls([])).toEqual([]);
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
   * and answers about fields that are not there.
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
