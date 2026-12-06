import { describe, expect, test } from "bun:test";
import { pngAttachment, scriptedSummary, testModel } from "@wraith-ai/testing";
import {
  COMPACTION_TEMPLATE,
  IMAGE_TOKEN_ESTIMATE,
  applyCompaction,
  compactionSpend,
  contextUsage,
  createCompactor,
  defaultCompactionPolicy,
  estimateTokens,
  findCut,
  renderTranscript,
} from "../../src/agent/compact";
import type { CompactionInput, Compactor, CompactorOptions } from "../../src/agent/compact";
import type { ModelMessage } from "../../src/agent/messages";
import { AgentError } from "../../src/errors";
import { toolResultMessage, userMessage } from "../../src/agent/messages";

/**
 * L1 — compaction decisions, without a model where possible.
 *
 * The cut is the part worth testing hardest: splitting a tool call from its
 * result does not make the answer worse, it makes the provider reject the
 * request.
 */

/**
 * A compactor driven the way the loop drives it: the run's model, with its
 * window, comes with each history. That model here is one that never answers.
 */
function compactorFor(contextLimit: number, options: CompactorOptions) {
  const compactor: Compactor = createCompactor(options);
  const model = testModel(scriptedSummary("the run's model was not to be asked").model, { contextLimit });
  return {
    maybeCompact: (input: Omit<CompactionInput, "model">) => compactor.maybeCompact({ ...input, model }),
    compactNow: (input: Omit<CompactionInput, "model">, note?: string) =>
      compactor.compactNow?.({ ...input, model }, note),
  };
}

const assistantWithCall = (id: string): ModelMessage => ({
  role: "assistant",
  content: [{ type: "tool-call", toolCallId: id, toolName: "read_file", input: { path: "a.ts" } }],
});

const toolResult = (id: string, value = "contents"): ModelMessage => ({
  role: "tool",
  content: [
    {
      type: "tool-result",
      toolCallId: id,
      toolName: "read_file",
      output: { type: "text", value },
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

/**
 * The last turns alone can outgrow the window — one turn reading many files.
 * Cutting at turn starts only, the compactor then cut right after its own
 * summary (a user message) and re-summarized it on every step, shrinking nothing.
 */
describe("the kept tail has a budget", () => {
  const big = "x".repeat(4_000); // about 1 000 tokens
  const heavy: ModelMessage[] = [
    userMessage("turn 0"),
    { role: "assistant", content: big },
    userMessage("turn 1"),
    { role: "assistant", content: big },
    userMessage("turn 2"),
    { role: "assistant", content: big },
  ];

  test("a tail over budget is cut inside the turn, never in front of a tool result", () => {
    const messages = [
      userMessage("read everything"),
      assistantWithCall("c1"),
      toolResult("c1", big),
      assistantWithCall("c2"),
      toolResult("c2"),
    ];
    const budget = estimateTokens(messages.slice(3));

    const cut = findCut(messages, 2, budget);
    expect(cut).toBe(3);
    expect(messages[cut]?.role).toBe("assistant");
    // A budget that fits only the result moves past it rather than orphan it.
    expect(findCut(messages, 2, estimateTokens(messages.slice(4)))).toBe(5);
  });

  test("without a budget the cut stays at the turn boundary", () => {
    expect(findCut(heavy, 2)).toBe(2);
  });

  test("a compaction leaves a history that fits, so the next step does not summarize again", async () => {
    const summarizer = scriptedSummary("## Goal\nsummary text");
    const compactor = compactorFor(2_200, {
      model: summarizer.model as never,
      policy: { bufferTokens: 100, reserveOutputTokens: 100, keepLastTurns: 2 },
    });

    const first = await compactor.maybeCompact({ messages: heavy });
    expect(first).not.toBeNull();
    const compacted = applyCompaction(heavy, first ?? { summary: "", keptMessages: 0 });

    expect(await compactor.maybeCompact({ messages: compacted })).toBeNull();
    expect(summarizer.calls).toHaveLength(1);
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

/**
 * L1 — the one sum a status bar and the compactor must agree on.
 */
describe("contextUsage", () => {
  const policy = { ...defaultCompactionPolicy, bufferTokens: 100, reserveOutputTokens: 100 };

  test("measures against the compaction threshold, not the window", () => {
    const usage = contextUsage(policy, 1_000, 400);

    expect(usage.limit).toBe(1_000);
    expect(usage.threshold).toBe(800);
    // 50% of the threshold, not the 40% a bar drawn against the window shows —
    // and the difference is the whole point: the second number says there is
    // room at the moment compaction takes half the history away.
    expect(usage.fraction).toBe(0.5);
  });

  test("caps at one instead of reporting more than full", () => {
    expect(contextUsage(policy, 1_000, 5_000).fraction).toBe(1);
  });

  test("a window with no room left over reads as empty, not as full", () => {
    // A bar would draw nothing here, and the compactor below leaves it alone:
    // summarizing cannot make a 150-token window usable.
    expect(contextUsage(policy, 150, 100).fraction).toBe(0);
  });

  test("before the first request there is nothing measured yet", () => {
    expect(contextUsage(policy, 1_000).used).toBe(0);
  });
});

describe("createCompactor", () => {
  const summarizer = () => scriptedSummary("## Goal\nship M4", { inputTokens: 90, outputTokens: 20 });

  /**
   * The compactor asks `contextUsage` rather than computing a threshold of its
   * own, and this is where that is checked: two thresholds computed separately
   * would drift, and the first symptom would be a bar that is wrong only at the
   * moment somebody watches it fill.
   */
  test("fires exactly where the shared sum reaches one", async () => {
    const policy = { bufferTokens: 100, reserveOutputTokens: 100, keepLastTurns: 1 };
    const compactor = compactorFor(1_000, {
      model: summarizer().model as never,
      policy,
    });
    const messages = conversation(3);
    const full = { ...defaultCompactionPolicy, ...policy };
    const threshold = contextUsage(full, 1_000).threshold;

    expect(contextUsage(full, 1_000, threshold - 1).fraction).toBeLessThan(1);
    expect(await compactor.maybeCompact({ messages, lastInputTokens: threshold - 1 })).toBeNull();

    expect(contextUsage(full, 1_000, threshold).fraction).toBe(1);
    expect(await compactor.maybeCompact({ messages, lastInputTokens: threshold })).not.toBeNull();
  });

  test("does nothing while the history still fits", async () => {
    const compactor = compactorFor(1_000_000, {
      model: summarizer().model as never,
    });
    expect(await compactor.maybeCompact({ messages: conversation(4) })).toBeNull();
  });

  test("summarizes the head and keeps the tail once the window is tight", async () => {
    const scripted = summarizer();
    const compactor = compactorFor(1_000, {
      model: scripted.model as never,
      policy: { bufferTokens: 100, reserveOutputTokens: 100, keepLastTurns: 1 },
    });

    const messages = conversation(6);
    const result = await compactor.maybeCompact({ messages, lastInputTokens: 950 });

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

  test("keys its request by the cache key the caller passes", async () => {
    const scripted = summarizer();
    const keys: (string | undefined)[] = [];
    const compactor = compactorFor(300, {
      model: testModel(scripted.model, {
        requestFields: (key) => {
          keys.push(key);
          return { providerOptions: { vendor: { prompt_cache_key: key } }, headers: { "session-id": String(key) } };
        },
      }),
      policy: { bufferTokens: 50, reserveOutputTokens: 50, keepLastTurns: 1 },
    });
    await compactor.maybeCompact({ messages: conversation(6), cacheKey: "session-1" });

    expect(keys).toEqual(["session-1"]);
    expect(scripted.requests[0]?.options?.["providerOptions"]).toEqual({
      vendor: { prompt_cache_key: "session-1" },
    });
    expect(scripted.requests[0]?.options?.["headers"]).toMatchObject({ "session-id": "session-1" });
  });

  test("sends the template as the system prompt", async () => {
    const scripted = summarizer();
    const compactor = compactorFor(300, {
      model: scripted.model as never,
      policy: { bufferTokens: 50, reserveOutputTokens: 50, keepLastTurns: 1 },
    });
    await compactor.maybeCompact({ messages: conversation(6) });

    expect(JSON.stringify(scripted.calls[0])).toContain(COMPACTION_TEMPLATE.slice(0, 40));
  });

  test("trusts the provider's token count over its own estimate", async () => {
    const scripted = summarizer();
    const compactor = compactorFor(1_000, {
      model: scripted.model as never,
      policy: { bufferTokens: 100, reserveOutputTokens: 100, keepLastTurns: 1 },
    });

    const messages = conversation(3);
    expect(await compactor.maybeCompact({ messages })).toBeNull();
    expect(await compactor.maybeCompact({ messages, lastInputTokens: 950 })).not.toBeNull();
  });

  test("gives up rather than dropping everything when there is no tail to keep", async () => {
    const compactor = compactorFor(100, {
      model: summarizer().model as never,
      policy: { bufferTokens: 10, reserveOutputTokens: 10, keepLastTurns: 2 },
    });

    expect(await compactor.maybeCompact({ messages: conversation(1) })).toBeNull();
  });

  test("says it started only when a summary is really being written", async () => {
    const tight = compactorFor(300, {
      model: summarizer().model as never,
      policy: { bufferTokens: 50, reserveOutputTokens: 50, keepLastTurns: 1 },
    });
    const roomy = compactorFor(1_000_000, { model: summarizer().model as never });

    let started = 0;
    const onStart = () => {
      started += 1;
    };
    await roomy.maybeCompact({ messages: conversation(6), onStart });
    expect(started).toBe(0);
    await tight.maybeCompact({ messages: conversation(6), onStart });
    expect(started).toBe(1);
  });

  test("an empty summary is treated as a failure to compact", async () => {
    const compactor = compactorFor(300, {
      model: scriptedSummary("   ").model as never,
      policy: { bufferTokens: 50, reserveOutputTokens: 50, keepLastTurns: 1 },
    });

    expect(await compactor.maybeCompact({ messages: conversation(6) })).toBeNull();
  });

  /**
   * `/compact`: the same summary, asked for. One line separates it from
   * the automatic road — the threshold — and these hold that it is only one.
   */
  describe("compactNow", () => {
    const roomy = (model: unknown, keepLastTurns = 1) =>
      compactorFor(1_000_000, {
        model: model as never,
        policy: { bufferTokens: 100, reserveOutputTokens: 100, keepLastTurns },
      });

    test("compacts below the threshold, where maybeCompact declines, and bills alike", async () => {
      const scripted = summarizer();
      const compactor = roomy(scripted.model);
      const messages = conversation(6);

      expect(await compactor.maybeCompact({ messages })).toBeNull();
      const result = await compactor.compactNow?.({ messages });

      // The tail is the automatic one: the last turn stays word for word.
      expect(result).toMatchObject({ droppedMessages: 20, keptMessages: 4 });
      expect(result?.usage).toEqual({ inputTokens: 90, outputTokens: 20, totalTokens: 110 });
      expect(scripted.calls).toHaveLength(1);
    });

    test("the note goes ahead of the transcript, trimmed; a blank one is no note", async () => {
      const scripted = summarizer();
      const compactor = roomy(scripted.model);
      const messages = conversation(6);

      await compactor.compactNow?.({ messages }, "  keep the file list  ");
      await compactor.compactNow?.({ messages }, "   ");
      await compactor.compactNow?.({ messages });

      const [noted, blank, bare] = scripted.calls.map((call) => JSON.stringify(call));
      expect(noted).toContain("summary: keep the file list\\n\\nHere is the transcript to compact");
      expect(blank).toBe(bare as string);
      expect(bare).not.toContain("The user asked");
    });

    test("without a note it sends exactly what the automatic road sends", async () => {
      const automatic = summarizer();
      const asked = summarizer();
      const tight = (model: unknown) =>
        compactorFor(300, {
          model: model as never,
          policy: { bufferTokens: 50, reserveOutputTokens: 50, keepLastTurns: 1 },
        });
      const messages = conversation(6);

      await tight(automatic.model).maybeCompact({ messages });
      await tight(asked.model).compactNow?.({ messages });

      expect(automatic.calls).toHaveLength(1);
      expect(asked.calls[0]).toEqual(automatic.calls[0]);
    });

    test("a session with nothing older than the tail is left alone, and no model is asked", async () => {
      const scripted = summarizer();
      let started = 0;

      const result = await roomy(scripted.model, 2).compactNow?.({
        messages: conversation(2),
        onStart: () => {
          started += 1;
        },
      });

      expect(result).toBeNull();
      expect(scripted.calls).toHaveLength(0);
      expect(started).toBe(0);
    });
  });
});

/**
 * The window that says the conversation is full is the run's; the one that
 * says whether a summary request fits is the summariser's. A cheaper
 * summariser often has a smaller one, and its request would fail on every step.
 */
describe("who summarises", () => {
  const tight = { bufferTokens: 50, reserveOutputTokens: 50, keepLastTurns: 1 };
  const runOf = (text: string, pricing = { input: 1, output: 2 }) => {
    const scripted = scriptedSummary(text, { inputTokens: 90, outputTokens: 20 });
    return { scripted, model: testModel(scripted.model, { ref: "vendor:big", contextLimit: 300, pricing }) };
  };

  test("a summariser too small for the transcript leaves it to the run's model, and says so", async () => {
    const own = scriptedSummary("## Goal\nfrom the small one");
    const run = runOf("## Goal\nfrom the run's model");
    const compactor = createCompactor({
      model: testModel(own.model, { ref: "vendor:small", contextLimit: 4_200, pricing: { input: 100, output: 100 } }),
      policy: tight,
    });

    const result = await compactor.maybeCompact({ messages: conversation(6), model: run.model });

    expect(own.calls).toHaveLength(0);
    expect(run.scripted.calls).toHaveLength(1);
    expect(result?.summary).toContain("from the run's model");
    expect(result?.fellBack).toMatch(/^the transcript needs about \d+ tokens and vendor:small holds 4200/);
    // Billed at the prices of the model that wrote it.
    expect(result?.usage.costMicros).toBe(90 * 1 + 20 * 2);
  });

  test("a summariser with room writes it, at its own prices", async () => {
    const own = scriptedSummary("## Goal\nfrom the small one", { inputTokens: 90, outputTokens: 20 });
    const run = runOf("unused");
    const compactor = createCompactor({
      model: testModel(own.model, { contextLimit: 100_000, pricing: { input: 3, output: 3 } }),
      policy: tight,
    });

    const result = await compactor.maybeCompact({ messages: conversation(6), model: run.model });

    expect(run.scripted.calls).toHaveLength(0);
    expect(result?.fellBack).toBeUndefined();
    expect(result?.usage.costMicros).toBe(110 * 3);
  });

  test("a summariser whose window is unknown is tried, since only its provider can say", async () => {
    const own = scriptedSummary("## Goal\nfrom the small one");
    const run = runOf("unused");
    const compactor = createCompactor({ model: own.model as never, policy: tight });

    const result = await compactor.maybeCompact({ messages: conversation(6), model: run.model });

    expect(own.calls).toHaveLength(1);
    expect(result?.fellBack).toBeUndefined();
  });

  test("without a model of its own, the run's model summarises at the run's prices", async () => {
    const run = runOf("## Goal\nfrom the run's model", { input: 10, output: 10 });
    const compactor = createCompactor({ policy: tight });

    const result = await compactor.maybeCompact({ messages: conversation(6), model: run.model });

    expect(result?.summary).toContain("from the run's model");
    expect(result?.fellBack).toBeUndefined();
    expect(result?.usage.costMicros).toBe(110 * 10);
  });

  test("a run's model with no known window is refused, not compacted against a guess", async () => {
    const run = runOf("unused");
    const compactor = createCompactor({ policy: tight });
    const model = { ...run.model, contextLimit: undefined };

    const refused = await compactor.maybeCompact({ messages: conversation(6), model }).catch((error) => error);

    expect(refused).toBeInstanceOf(AgentError);
    expect((refused as AgentError).code).toBe("compaction/unknown-window");
    expect(run.scripted.calls).toHaveLength(0);
  });
});

describe("the summary's length", () => {
  const tight = { bufferTokens: 50, reserveOutputTokens: 50, keepLastTurns: 1 };
  const capOf = (scripted: { requests: { options?: Record<string, unknown> }[] }) =>
    scripted.requests[0]?.options?.["maxOutputTokens"];

  /**
   * A fixed cap of ours cut long sessions' summaries short, and the cut summary
   * replaced the history: the end, where the latest work was described, was lost.
   */
  test("a summary cut off at its output limit is refused, and the refusal carries what it cost", async () => {
    const scripted = scriptedSummary("## Goal\nship M4 and then", {
      inputTokens: 90,
      outputTokens: 20,
      finishReason: "length",
    });
    const model = testModel(scripted.model, { ref: "vendor:big", contextLimit: 100_000, pricing: { input: 1, output: 2 } });
    const compactor = createCompactor({ policy: tight });

    const refused = await compactor.compactNow?.({ messages: conversation(6), model }).catch((error) => error);

    expect(refused).toBeInstanceOf(AgentError);
    expect((refused as AgentError).code).toBe("compaction/truncated");
    expect((refused as AgentError).message).toContain("vendor:big");
    expect(compactionSpend(refused)?.costMicros).toBe(90 * 1 + 20 * 2);
    expect(compactionSpend(new AgentError("compaction/unknown-window", "no window"))).toBeUndefined();
  });

  test("a cap someone set is named in the refusal, since raising it is the way out", async () => {
    const scripted = scriptedSummary("cut", { finishReason: "length" });
    const model = testModel(scripted.model, { contextLimit: 100_000 });
    const compactor = createCompactor({ policy: { ...tight, summaryMaxTokens: 500 } });

    const refused = (await compactor.compactNow?.({ messages: conversation(6), model }).catch((error) => error)) as AgentError;

    expect(refused.message).toContain("(500 tokens)");
    expect(refused.message).toContain("compaction.summaryMaxTokens");
  });

  test("without a cap the summary may run to the model's output limit", async () => {
    const scripted = scriptedSummary("## Goal\nship M4");
    const model = testModel(scripted.model, { contextLimit: 1_000_000, info: { outputLimit: 32_000 } });

    await createCompactor({ policy: tight }).compactNow?.({ messages: conversation(6), model });

    expect(capOf(scripted)).toBe(32_000);
  });

  test("and no further than the room the window has left after the transcript", async () => {
    const scripted = scriptedSummary("## Goal\nship M4");
    const model = testModel(scripted.model, { contextLimit: 2_000, info: { outputLimit: 32_000 } });

    await createCompactor({ policy: tight }).compactNow?.({ messages: conversation(6), model });

    const cap = capOf(scripted) as number;
    expect(cap).toBeGreaterThan(0);
    expect(cap).toBeLessThan(2_000 - tight.bufferTokens);
  });

  test("a cap someone set is sent as it is", async () => {
    const scripted = scriptedSummary("## Goal\nship M4");
    const model = testModel(scripted.model, { contextLimit: 1_000_000, info: { outputLimit: 32_000 } });

    await createCompactor({ policy: { ...tight, summaryMaxTokens: 1_234 } }).compactNow?.({
      messages: conversation(6),
      model,
    });

    expect(capOf(scripted)).toBe(1_234);
  });

  test("with nothing known about the summariser, no cap is sent and the provider's own applies", async () => {
    const own = scriptedSummary("## Goal\nship M4");
    const run = testModel(scriptedSummary("unused").model, { contextLimit: 300 });

    await createCompactor({ model: own.model as never, policy: tight }).compactNow?.({
      messages: conversation(6),
      model: run,
    });

    expect(own.requests).toHaveLength(1);
    expect(capOf(own)).toBeUndefined();
  });
});

describe("estimateTokens", () => {
  test("scales with the size of the history", () => {
    expect(estimateTokens(conversation(1))).toBeLessThan(estimateTokens(conversation(10)));
    expect(estimateTokens([])).toBe(0);
  });

  test("counts an image as one image, not as its base64", () => {
    // About 4 MB of base64, which read as text would be a million tokens.
    const big = pngAttachment();
    const image = { ...big, data: big.data + "A".repeat(4 * 1024 * 1024 - big.data.length) };
    const prompt = userMessage({ text: "", attachments: [image] });
    const result = toolResultMessage([{ toolCallId: "c", toolName: "read_file", output: "a.png", attachments: [image] }]);

    expect(estimateTokens([prompt])).toBeLessThan(IMAGE_TOKEN_ESTIMATE + 10);
    expect(estimateTokens([result])).toBeLessThan(IMAGE_TOKEN_ESTIMATE + 100);
  });
});

test("a tool result's images do not reach the summariser as base64", () => {
  const image = pngAttachment();
  const result = toolResultMessage([{ toolCallId: "c", toolName: "read_file", output: "a.png", attachments: [image] }]);
  const transcript = renderTranscript([result]);
  expect(transcript).toContain("attachment omitted");
  expect(transcript).not.toContain(image.data);
});
