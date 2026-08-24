import { describe, expect, test } from "bun:test";
import {
  collect,
  eventsOfType,
  fixedClock,
  scriptedModel,
  sequentialIds,
  stubToolRunner,
} from "@wraith-ai/testing";
import { createAgent } from "../../src/agent/agent";
import type { Compactor } from "../../src/agent/compact";
import { run } from "../../src/agent/loop";
import { userMessage } from "../../src/agent/messages";
import { isStepCount } from "../../src/agent/stop";
import { applyRecords } from "../../src/session/format";
import { createSession } from "../../src/session/session";

/**
 * L2 — the heart of the milestone.
 *
 * Assertions are on the sequence of event types plus chosen fields, never on
 * whole objects: an event gaining a field must not break the suite.
 */

function agentWith(
  steps: Parameters<typeof scriptedModel>[0],
  overrides: Partial<Parameters<typeof createAgent>[0]> = {},
) {
  const scripted = scriptedModel(steps);
  const agent = createAgent({
    model: scripted.model as never,
    modelId: "vendor/model",
    providerName: "stub",
    now: fixedClock(),
    newId: sequentialIds(),
    ...overrides,
  });
  return { agent, scripted };
}

function session() {
  return createSession("session-1", {}, 0);
}

const recordingTools = (output: unknown = "ok") => stubToolRunner({ output });

describe("a plain answer", () => {
  test("emits the whole lifecycle and no tool events", async () => {
    const { agent } = agentWith([{ text: "Hello there.", inputTokens: 10, outputTokens: 4 }]);

    const { types, events, result } = await collect(run(agent, { session: session(), prompt: "hi" }));

    expect(types).toEqual([
      "run-start",
      "step-start",
      "text-delta",
      "step-finish",
      "run-finish",
    ]);
    expect(result.text).toBe("Hello there.");
    expect(result.reason).toBe("stop");
    expect(eventsOfType(events, "run-finish")[0]?.usage).toEqual({
      inputTokens: 10,
      outputTokens: 4,
      totalTokens: 14,
    });
  });

  test("every event is JSON-serialisable and carries the run identity", async () => {
    const { agent } = agentWith([{ text: "hi" }]);
    const { events } = await collect(run(agent, { session: session(), prompt: "hi" }));

    for (const event of events) {
      expect(JSON.parse(JSON.stringify(event))).toEqual(event);
      expect(event.runId).toBe("run-1");
      expect(event.parentRunId).toBeNull();
      expect(typeof event.ts).toBe("number");
    }
  });

  test("a sub-agent run is marked with its parent", async () => {
    const { agent } = agentWith([{ text: "hi" }]);
    const { events } = await collect(
      run(agent, { session: session(), prompt: "hi" }, { parentRunId: "run-parent" }),
    );
    expect(events.every((event) => event.parentRunId === "run-parent")).toBe(true);
  });
});

describe("one tool call", () => {
  test("runs the tool and feeds the result back for a second step", async () => {
    const tools = recordingTools("file contents");
    const { agent, scripted } = agentWith(
      [
        {
          text: "Looking. ",
          toolCalls: [{ toolCallId: "c1", toolName: "read_file", input: { path: "a.txt" } }],
        },
        { text: "It says hello." },
      ],
      { tools },
    );

    const { types, result } = await collect(
      run(agent, { session: session(), prompt: "read a.txt" }),
    );

    expect(types).toEqual([
      "run-start",
      "step-start",
      "text-delta",
      "tool-call",
      "step-finish",
      "tool-result",
      "step-start",
      "text-delta",
      "step-finish",
      "run-finish",
    ]);

    expect(tools.seen).toEqual([
      { toolCallId: "c1", toolName: "read_file", input: { path: "a.txt" } },
    ]);
    expect(result.text).toBe("Looking. It says hello.");
    expect(scripted.calls).toHaveLength(2);
  });

  test("the second call carries the assistant turn and our tool result", async () => {
    const { agent, scripted } = agentWith(
      [
        {
          toolCalls: [{ toolCallId: "c1", toolName: "read_file", input: { path: "a.txt" } }],
        },
        { text: "done" },
      ],
      { tools: recordingTools("file contents") },
    );

    await collect(run(agent, { session: session(), prompt: "read a.txt" }));

    const secondPrompt = JSON.stringify(scripted.calls[1]);
    expect(secondPrompt).toContain("tool-call");
    expect(secondPrompt).toContain("file contents");
    expect(secondPrompt).toContain("c1");
  });

  test("usage accumulates across steps", async () => {
    const { agent } = agentWith(
      [
        {
          inputTokens: 10,
          outputTokens: 2,
          toolCalls: [{ toolCallId: "c1", toolName: "read_file", input: {} }],
        },
        { text: "done", inputTokens: 20, outputTokens: 5 },
      ],
      { tools: recordingTools() },
    );

    const { result } = await collect(run(agent, { session: session(), prompt: "go" }));
    expect(result.usage).toEqual({ inputTokens: 30, outputTokens: 7, totalTokens: 37 });
  });
});

describe("parallel tool calls", () => {
  test("all of them run and all results land in one message", async () => {
    const tools = recordingTools();
    const { agent, scripted } = agentWith(
      [
        {
          toolCalls: [
            { toolCallId: "c1", toolName: "read_file", input: { path: "a" } },
            { toolCallId: "c2", toolName: "read_file", input: { path: "b" } },
          ],
        },
        { text: "both read" },
      ],
      { tools },
    );

    const { types } = await collect(run(agent, { session: session(), prompt: "read both" }));

    expect(types.filter((type) => type === "tool-call")).toHaveLength(2);
    expect(types.filter((type) => type === "tool-result")).toHaveLength(2);
    expect(tools.seen.map((call) => call.toolCallId)).toEqual(["c1", "c2"]);

    // One tool message, not two — splitting them teaches the model to stop
    // calling tools in parallel.
    const sent = scripted.calls[1] as { role: string }[];
    expect(sent.filter((message) => message.role === "tool")).toHaveLength(1);
  });
});

describe("a failing tool", () => {
  test("is reported to the model as a result, and the run continues", async () => {
    const failing = stubToolRunner({
      error: { code: "tool/failed", message: "disk on fire", details: {} },
    });

    const { agent, scripted } = agentWith(
      [
        { toolCalls: [{ toolCallId: "c1", toolName: "read_file", input: {} }] },
        { text: "I could not read it." },
      ],
      { tools: failing },
    );

    const { types, result } = await collect(run(agent, { session: session(), prompt: "read" }));

    expect(types).toContain("tool-error");
    expect(types).not.toContain("tool-result");
    expect(types.at(-1)).toBe("run-finish");
    expect(result.reason).toBe("stop");
    expect(JSON.stringify(scripted.calls[1])).toContain("disk on fire");
  });

  test("an unknown tool is answered rather than crashing the run", async () => {
    const { agent } = agentWith([
      { toolCalls: [{ toolCallId: "c1", toolName: "nope", input: {} }] },
      { text: "no such tool" },
    ]);

    const { types } = await collect(run(agent, { session: session(), prompt: "go" }));
    expect(types).toContain("tool-error");
    expect(types.at(-1)).toBe("run-finish");
  });
});

describe("stopping", () => {
  test("maxSteps ends the run instead of looping forever", async () => {
    const { agent } = agentWith(
      [{ toolCalls: [{ toolCallId: "c1", toolName: "read_file", input: {} }] }],
      { tools: recordingTools(), maxSteps: 3 },
    );

    const { types, result } = await collect(run(agent, { session: session(), prompt: "go" }));

    expect(result.reason).toBe("max-steps");
    expect(types.filter((type) => type === "step-start")).toHaveLength(3);
    expect(types.at(-1)).toBe("run-finish");
  });

  test("a custom stop condition is honoured", async () => {
    const { agent } = agentWith(
      [{ toolCalls: [{ toolCallId: "c1", toolName: "read_file", input: {} }] }],
      { tools: recordingTools(), maxSteps: 10, stopWhen: isStepCount(1) },
    );

    const { types, result } = await collect(run(agent, { session: session(), prompt: "go" }));
    expect(result.reason).toBe("max-steps");
    expect(types.filter((type) => type === "step-start")).toHaveLength(1);
  });
});

describe("session records", () => {
  test("everything the run added, in order, ready for a store", async () => {
    const { agent } = agentWith(
      [
        { toolCalls: [{ toolCallId: "c1", toolName: "read_file", input: { path: "a.txt" } }] },
        { text: "done" },
      ],
      { tools: recordingTools("contents") },
    );

    const { result } = await collect(run(agent, { session: session(), prompt: "read a.txt" }));

    expect(result.records.map((record) => record.type)).toEqual([
      "meta", // which model is writing from here on
      "message", // the user prompt
      "usage",
      "message", // the assistant turn that called the tool
      "message", // the tool results
      "usage",
      "message", // the closing answer
    ]);
  });

  test("names the model that wrote the turn, and stops repeating itself", async () => {
    const { agent } = agentWith([{ text: "one" }], { modelRef: "cheap" });
    const start = session();

    const first = await collect(run(agent, { session: start, prompt: "hi" }));
    expect(first.result.records[0]).toEqual({
      type: "meta",
      meta: { model: "vendor/model", provider: "stub", profile: "cheap" },
    });
    expect(applyRecords(start, first.result.records).meta).toMatchObject({ profile: "cheap" });

    // Second turn of the same session: the identity did not change, so the log
    // gains nothing. Without this the record would repeat once per turn.
    const next = applyRecords(start, first.result.records);
    const second = await collect(run(agent, { session: next, prompt: "again" }));
    expect(second.result.records.map((record) => record.type)).not.toContain("meta");
  });

  test("a session resumed with another model records the switch", async () => {
    const first = agentWith([{ text: "one" }], { modelRef: "cheap" });
    const start = session();
    const before = await collect(run(first.agent, { session: start, prompt: "hi" }));

    const { agent: other } = agentWith([{ text: "two" }], { modelId: "vendor/other" });
    const resumed = applyRecords(start, before.result.records);
    const after = await collect(run(other, { session: resumed, prompt: "again" }));

    // The moment the model changes is also the moment the prompt cache resets,
    // so it has to be visible in the log rather than inferred afterwards.
    expect(after.result.records[0]).toEqual({
      type: "meta",
      meta: { model: "vendor/other", provider: "stub", profile: null },
    });

    // Found by running it: meta records merge key by key, so a profile that is
    // simply left out keeps standing next to a model it never ran on.
    expect(applyRecords(resumed, after.result.records).meta.profile).toBeNull();
  });

  test("replaying the records reproduces the run's history exactly", async () => {
    const { agent } = agentWith(
      [
        { toolCalls: [{ toolCallId: "c1", toolName: "read_file", input: {} }] },
        { text: "done" },
      ],
      { tools: recordingTools() },
    );

    const start = session();
    const { result } = await collect(run(agent, { session: start, prompt: "go" }));

    expect(applyRecords(start, result.records, 1).messages).toEqual(result.messages);
  });

  test("usage records add up to the run's total", async () => {
    const { agent } = agentWith([
      { text: "hi", inputTokens: 10, outputTokens: 4 },
    ]);

    const { result } = await collect(run(agent, { session: session(), prompt: "hi" }));
    const usageRecords = result.records.filter((record) => record.type === "usage");

    expect(applyRecords(session(), usageRecords, 1).usage).toEqual(result.usage);
  });
});

describe("compaction", () => {
  /** A compactor with a fixed opinion: the loop's wiring is what is under test. */
  const fakeCompactor = (times = 1): Compactor => {
    let remaining = times;
    return {
      async maybeCompact({ messages }) {
        if (remaining <= 0) return null;
        remaining -= 1;
        return {
          summary: `we were reading files (${messages.length} messages)`,
          keptMessages: 1,
          droppedMessages: messages.length - 1,
          tokensBefore: 900,
          tokensAfter: 40,
          usage: { inputTokens: 30, outputTokens: 10 },
        };
      },
    };
  };

  test("announces itself and shrinks the history before the model is called", async () => {
    const { agent, scripted } = agentWith([{ text: "carrying on" }], {
      compactor: fakeCompactor(),
    });

    const seeded = createSession("session-1", { messages: [userMessage("old talk")] }, 0);
    const { types, events, result } = await collect(run(agent, { session: seeded, prompt: "next" }));

    expect(types).toEqual([
      "run-start",
      "step-start",
      "compaction",
      "text-delta",
      "step-finish",
      "run-finish",
    ]);
    expect(eventsOfType(events, "compaction")[0]?.droppedMessages).toBe(1);
    expect(JSON.stringify(scripted.calls[0])).toContain("we were reading files");
    expect(JSON.stringify(scripted.calls[0])).not.toContain("old talk");
    expect(JSON.stringify(result.messages[0])).toContain("compacted away");
    // summary + the prompt that survived + the assistant's reply
    expect(result.messages).toHaveLength(3);
  });

  test("writes a compaction record and bills the summary to the session", async () => {
    const { agent } = agentWith([{ text: "ok", inputTokens: 5, outputTokens: 1 }], {
      compactor: fakeCompactor(),
    });

    const seeded = createSession("session-1", { messages: [userMessage("old talk")] }, 0);
    const { result } = await collect(run(agent, { session: seeded, prompt: "next" }));

    const compaction = result.records.find((record) => record.type === "compaction");
    expect(compaction).toMatchObject({ keptMessages: 1, droppedMessages: 1 });
    expect(result.usage.inputTokens).toBe(35);
    expect(applyRecords(seeded, result.records, 1).messages).toEqual(result.messages);
  });

  test("no compactor means no compaction events at all", async () => {
    const { agent } = agentWith([{ text: "hi" }]);
    const { types } = await collect(run(agent, { session: session(), prompt: "hi" }));
    expect(types).not.toContain("compaction");
  });
});

describe("prompt caching", () => {
  test("cache counters survive the trip into usage, events and records", async () => {
    const { agent } = agentWith([
      { text: "hi", inputTokens: 100, outputTokens: 5, cacheReadTokens: 80, cacheWriteTokens: 20 },
    ]);

    const { events, result } = await collect(run(agent, { session: session(), prompt: "hi" }));

    expect(eventsOfType(events, "run-finish")[0]?.usage).toMatchObject({
      cacheReadTokens: 80,
      cacheWriteTokens: 20,
    });
    expect(result.usage.cacheReadTokens).toBe(80);
    // The log carries them too, or `sessions show` would report a bill that
    // silently omits the cheap tokens.
    const usageRecords = result.records.filter((record) => record.type === "usage");
    expect(usageRecords[0]).toMatchObject({ usage: { cacheReadTokens: 80 } });
  });

  test("counters add up across steps like the rest of the bill", async () => {
    const { agent } = agentWith(
      [
        {
          toolCalls: [{ toolCallId: "call-1", toolName: "tool", input: {} }],
          cacheReadTokens: 10,
        },
        { text: "done", cacheReadTokens: 30 },
      ],
      { tools: recordingTools() },
    );

    const { result } = await collect(run(agent, { session: session(), prompt: "hi" }));
    expect(result.usage.cacheReadTokens).toBe(40);
  });

  test("a step's request begins with exactly what the previous one ended with", async () => {
    const { agent, scripted } = agentWith(
      [
        { text: "looking", toolCalls: [{ toolCallId: "call-1", toolName: "tool", input: {} }] },
        { text: "done" },
      ],
      { tools: recordingTools(), system: "You are a test." },
    );

    await collect(run(agent, { session: session(), prompt: "hi" }));

    const [first, second] = scripted.requests;
    const before = first?.prompt as unknown[];
    const after = second?.prompt as unknown[];

    // Nothing may be inserted before existing messages and nothing rewritten:
    // a provider caches a prefix, and a changed prefix is a cache thrown away
    // without a single error message (§5.12).
    expect(after.length).toBeGreaterThan(before.length);
    expect(after.slice(0, before.length)).toEqual(before);
    expect(second?.tools).toEqual(first?.tools);
  });
});

describe("cancellation", () => {
  test("an already-aborted signal ends the run with an error event, not a throw", async () => {
    const controller = new AbortController();
    controller.abort();
    const { agent } = agentWith([{ text: "should not be seen" }]);

    const { types, events, result } = await collect(
      run(agent, { session: session(), prompt: "hi" }, { signal: controller.signal }),
    );

    expect(result.reason).toBe("aborted");
    expect(types.at(-1)).toBe("error");
    expect(eventsOfType(events, "error")[0]?.error.code).toBe("run/aborted");
  });
});
