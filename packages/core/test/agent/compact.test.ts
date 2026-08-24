import { describe, expect, test } from "bun:test";
import { scriptedSummary } from "@wraith-ai/testing";
import {
  COMPACTION_TEMPLATE,
  applyCompaction,
  createCompactor,
  estimateTokens,
  findCut,
  renderTranscript,
} from "../../src/agent/compact";
import type { ModelMessage } from "../../src/agent/messages";
import { userMessage } from "../../src/agent/messages";

/**
 * L1 — compaction decisions, without a model where possible.
 *
 * The cut is the part worth testing hardest: splitting a tool call from its
 * result does not make the answer worse, it makes the provider reject the
 * request (§5.11).
 */

const assistantWithCall = (id: string): ModelMessage => ({
  role: "assistant",
  content: [{ type: "tool-call", toolCallId: id, toolName: "read_file", input: { path: "a.ts" } }],
});

const toolResult = (id: string): ModelMessage => ({
  role: "tool",
  content: [
    {
      type: "tool-result",
      toolCallId: id,
      toolName: "read_file",
      output: { type: "text", value: "contents" },
    },
  ],
});

function conversation(turns: number): ModelMessage[] {
  const messages: ModelMessage[] = [];
  for (let index = 0; index < turns; index += 1) {
    messages.push(
      userMessage(`ask ${index}`),
      assistantWithCall(`call-${index}`),
      toolResult(`call-${index}`),
      { role: "assistant", content: `answer ${index}` },
    );
  }
  return messages;
}

describe("findCut", () => {
  test("keeps the requested number of trailing turns", () => {
    const messages = conversation(4);
    expect(findCut(messages, 2)).toBe(8);
  });

  test("cuts nothing when the history is shorter than what should be kept", () => {
    expect(findCut(conversation(2), 2)).toBe(0);
    expect(findCut([], 2)).toBe(0);
  });

  test("never leaves a tool result whose call was dropped", () => {
    const orphaning: ModelMessage[] = [
      userMessage("one"),
      assistantWithCall("x"),
      userMessage("two"),
      toolResult("x"),
      { role: "assistant", content: "done" },
    ];

    const cut = findCut(orphaning, 1);
    expect(orphaning[cut]?.role).not.toBe("tool");
  });
});

describe("renderTranscript", () => {
  test("keeps tool calls and results as readable text", () => {
    const text = renderTranscript([assistantWithCall("c1"), toolResult("c1")]);
    expect(text).toContain("calls read_file");
    expect(text).toContain("result of read_file");
  });

  test("truncates a huge tool output instead of shipping it whole", () => {
    const huge: ModelMessage = {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "c1",
          toolName: "read_file",
          output: { type: "text", value: "x".repeat(50_000) },
        },
      ],
    };

    expect(renderTranscript([huge]).length).toBeLessThan(5_000);
  });

  test("drops attachments rather than describing them", () => {
    const withImage: ModelMessage = {
      role: "user",
      content: [{ type: "image", image: "data:image/png;base64,AAAA" }],
    };
    expect(renderTranscript([withImage])).toContain("attachment omitted");
  });
});

describe("createCompactor", () => {
  const summarizer = () => scriptedSummary("## Goal\nship M4", { inputTokens: 90, outputTokens: 20 });

  test("does nothing when the context limit is unknown", async () => {
    const compactor = createCompactor({ model: summarizer().model as never });
    expect(await compactor.maybeCompact({ messages: conversation(20) })).toBeNull();
  });

  test("does nothing while the history still fits", async () => {
    const compactor = createCompactor({
      model: summarizer().model as never,
      contextLimit: 1_000_000,
    });
    expect(await compactor.maybeCompact({ messages: conversation(4) })).toBeNull();
  });

  test("summarizes the head and keeps the tail once the window is tight", async () => {
    const scripted = summarizer();
    const compactor = createCompactor({
      model: scripted.model as never,
      contextLimit: 300,
      policy: { bufferTokens: 50, reserveOutputTokens: 50, keepLastTurns: 1 },
    });

    const messages = conversation(6);
    const result = await compactor.maybeCompact({ messages });

    expect(result).not.toBeNull();
    expect(result?.droppedMessages).toBe(20);
    expect(result?.keptMessages).toBe(4);

    const compacted = applyCompaction(messages, result ?? { summary: "", keptMessages: 0 });
    expect(compacted).toHaveLength(5);
    expect(JSON.stringify(compacted[0])).toContain("ship M4");
    expect(compacted.slice(1)).toEqual(messages.slice(-4));
    expect(result?.usage).toEqual({ inputTokens: 90, outputTokens: 20, totalTokens: 110 });
    expect(result?.tokensAfter).toBeLessThan(result?.tokensBefore ?? 0);
    expect(scripted.calls).toHaveLength(1);
  });

  test("sends the template as the system prompt", async () => {
    const scripted = summarizer();
    const compactor = createCompactor({
      model: scripted.model as never,
      contextLimit: 300,
      policy: { bufferTokens: 50, reserveOutputTokens: 50, keepLastTurns: 1 },
    });
    await compactor.maybeCompact({ messages: conversation(6) });

    expect(JSON.stringify(scripted.calls[0])).toContain(COMPACTION_TEMPLATE.slice(0, 40));
  });

  test("trusts the provider's token count over its own estimate", async () => {
    const scripted = summarizer();
    const compactor = createCompactor({
      model: scripted.model as never,
      contextLimit: 1_000,
      policy: { bufferTokens: 100, reserveOutputTokens: 100, keepLastTurns: 1 },
    });

    const messages = conversation(3);
    expect(await compactor.maybeCompact({ messages })).toBeNull();
    expect(await compactor.maybeCompact({ messages, lastInputTokens: 950 })).not.toBeNull();
  });

  test("gives up rather than dropping everything when there is no tail to keep", async () => {
    const compactor = createCompactor({
      model: summarizer().model as never,
      contextLimit: 100,
      policy: { bufferTokens: 10, reserveOutputTokens: 10, keepLastTurns: 2 },
    });

    expect(await compactor.maybeCompact({ messages: conversation(1) })).toBeNull();
  });

  test("an empty summary is treated as a failure to compact", async () => {
    const compactor = createCompactor({
      model: scriptedSummary("   ").model as never,
      contextLimit: 300,
      policy: { bufferTokens: 50, reserveOutputTokens: 50, keepLastTurns: 1 },
    });

    expect(await compactor.maybeCompact({ messages: conversation(6) })).toBeNull();
  });
});

describe("estimateTokens", () => {
  test("scales with the size of the history", () => {
    expect(estimateTokens(conversation(1))).toBeLessThan(estimateTokens(conversation(10)));
    expect(estimateTokens([])).toBe(0);
  });
});
