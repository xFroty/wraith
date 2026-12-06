import { describe, expect, test } from "bun:test";
import { MockLanguageModelV4, simulateReadableStream } from "ai/test";
import {
  collect,
  eventsOfType,
  fixedClock,
  scriptedModel,
  sequentialIds,
  stubToolRunner,
  testModel,
} from "@wraith-ai/testing";
import { type Agent, type AgentOptions, createAgent } from "../../src/agent/agent";
import type { CompactionInput, Compactor } from "../../src/agent/compact";
import { createInbox } from "../../src/agent/inbox";
import { run } from "../../src/agent/loop";
import { userMessage } from "../../src/agent/messages";
import { hasToolCall } from "../../src/agent/stop";
import type { ToolRunner } from "../../src/agent/tools";
import { AgentError, isAgentError } from "../../src/errors";
import type { AgentEvent } from "../../src/events/types";
import type { Model } from "../../src/providers/model";
import { lastInstructions } from "../../src/agent/instructions";
import { advanceStats, applyRecords, emptyStats, type SessionRecordInput } from "../../src/session/format";
import { createSession, type Session } from "../../src/session/session";

/**
 * L2 — the heart of the milestone.
 *
 * Assertions are on the sequence of event types plus chosen fields, never on
 * whole objects: an event gaining a field must not break the suite.
 */

function agentWith(
  steps: Parameters<typeof scriptedModel>[0],
  { model, ...overrides }: Partial<Omit<AgentOptions, "model">> & { model?: Partial<Model> } = {},
) {
  const scripted = scriptedModel(steps);
  // A compactor measures against the run's window, so an agent given one gets one.
  const window = overrides.compactor !== undefined && model?.contextLimit === undefined ? { contextLimit: 100_000 } : {};
  const agent = createAgent({
    model: testModel(scripted.model, { ...window, ...model }),
    now: fixedClock(),
    newId: sequentialIds(),
    ...overrides,
  });
  return { agent, scripted };
}

function session() {
  return createSession("session-1", {}, 0);
}

/** The history a run leaves: the session it started from with the run's records applied. */
function historyAfter(records: readonly SessionRecordInput[], start: Session = session()) {
  return applyRecords(start, records, 1).messages;
}

/**
 * The records replay the history the run lived: a run resumed from them sends the model what
 * the last request sent, then the last answer and the new prompt. Compared as sent, because
 * that is the prefix a resumed session's cache depends on.
 */
async function expectResumeContinues(
  agent: Agent,
  scripted: { calls: unknown[] },
  start: Session,
  records: readonly SessionRecordInput[],
) {
  const last = scripted.calls.at(-1) as { role: string }[];
  await collect(run(agent, { session: applyRecords(start, records, 1), prompt: "and then?" }));
  const resumed = scripted.calls.at(-1) as { role: string }[];

  expect(resumed.slice(0, last.length)).toEqual(last);
  expect(resumed.slice(last.length).map((message) => message.role)).toEqual(["assistant", "user"]);
}

/**
 * A model that streams exactly these provider chunks, one request after another, each opened
 * and finished the way a provider does: for parts the scripted model cannot shape.
 */
function streamsOf(...requests: readonly (readonly Record<string, unknown>[])[]) {
  let call = 0;
  return new MockLanguageModelV4({
    doStream: async () => {
      const chunks = requests[Math.min(call, requests.length - 1)] ?? [];
      call += 1;
      const calls = chunks.some((chunk) => chunk["type"] === "tool-call");
      return {
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start", warnings: [] },
            ...chunks,
            {
              type: "finish",
              finishReason: { unified: calls ? "tool-calls" : "stop", raw: undefined },
              usage: { inputTokens: { total: 0 }, outputTokens: { total: 0 } },
            },
          ] as never[],
        }),
      };
    },
  });
}

/** Text and reasoning events as `type step:index`, in the order they came. */
function partsOf(events: readonly AgentEvent[]): string[] {
  return events.flatMap((event) =>
    "index" in event ? [`${event.type} ${String(event.step)}:${String(event.index)}`] : [],
  );
}

// What a record says, without when it was made: the clock is not what these tests are about.
function undated(record: object | undefined): Record<string, unknown> | undefined {
  if (record === undefined) return undefined;
  const copy: Record<string, unknown> = { ...record };
  delete copy["ts"];
  return copy;
}

const recordingTools = (output: unknown = "ok") => stubToolRunner({ output });

describe("the request's cache fields", () => {
  test("are keyed by the session the run is given, so one agent serves many", async () => {
    const keys: (string | undefined)[] = [];
    const { agent, scripted } = agentWith([{ text: "a" }, { text: "b" }], {
      model: {
        requestFields: (key) => {
          keys.push(key);
          return { providerOptions: { vendor: { prompt_cache_key: key } }, headers: { "session-id": String(key) } };
        },
      },
    });

    await collect(run(agent, { session: createSession("session-a", {}, 0), prompt: "hi" }));
    await collect(run(agent, { session: createSession("session-b", {}, 0), prompt: "hi" }));

    expect(keys).toEqual(["session-a", "session-b"]);
    expect(scripted.requests.map((request) => request.options?.["providerOptions"])).toEqual([
      { vendor: { prompt_cache_key: "session-a" } },
      { vendor: { prompt_cache_key: "session-b" } },
    ]);
    expect(scripted.requests[1]?.options?.["headers"]).toMatchObject({ "session-id": "session-b" });
  });
});

describe("a plain answer", () => {
  test("emits the whole lifecycle and no tool events", async () => {
    const { agent } = agentWith([{ text: "Hello there.", inputTokens: 10, outputTokens: 4 }]);

    const { types, events, result } = await collect(run(agent, { session: session(), prompt: "hi" }));

    expect(types).toEqual([
      "run-start",
      "step-start",
      "response-start",
      "text-start",
      "text-delta",
      "text-end",
      "step-finish",
      "run-finish",
    ]);
    expect(eventsOfType(events, "run-finish")[0]?.text).toBe("Hello there.");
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

describe("what the model is doing, for a status line", () => {
  test("each step says when its answer starts arriving", async () => {
    const { agent } = agentWith(
      [
        { toolCalls: [{ toolCallId: "c1", toolName: "read_file", input: { path: "a.txt" } }] },
        { text: "done" },
      ],
      { tools: recordingTools() },
    );

    const { types, events } = await collect(run(agent, { session: session(), prompt: "read" }));

    expect(eventsOfType(events, "response-start").map((event) => event.step)).toEqual([0, 1]);
    expect(types.slice(1, 4)).toEqual(["step-start", "response-start", "tool-input-start"]);
  });

  test("reasoning is bracketed, so a front end can say the model is thinking", async () => {
    const { agent } = agentWith([{ reasoning: "weighing it", text: "ok" }]);

    const { types } = await collect(run(agent, { session: session(), prompt: "think" }));

    expect(types).toEqual([
      "run-start",
      "step-start",
      "response-start",
      "reasoning-start",
      "reasoning-delta",
      "reasoning-end",
      "text-start",
      "text-delta",
      "text-end",
      "step-finish",
      "run-finish",
    ]);
  });

  test("a call is named while its arguments are still being written", async () => {
    const { agent } = agentWith(
      [
        { toolCalls: [{ toolCallId: "c1", toolName: "write_file", input: { path: "a.txt" } }] },
        { text: "done" },
      ],
      { tools: recordingTools() },
    );

    const { types, events } = await collect(run(agent, { session: session(), prompt: "write" }));

    expect(eventsOfType(events, "tool-input-start")[0]).toMatchObject({
      toolCallId: "c1",
      toolName: "write_file",
    });
    expect(types.indexOf("tool-input-start")).toBeLessThan(types.indexOf("tool-call"));
  });

  test("parts are numbered per step in the order they start, though the SDK's ids repeat", async () => {
    // Both requests name their parts `txt-0` and `reasoning-0`, as openai-compatible does.
    const agent = createAgent({
      model: testModel(
        streamsOf(
          [
            { type: "reasoning-start", id: "reasoning-0" },
            { type: "reasoning-delta", id: "reasoning-0", delta: "weighing it" },
            { type: "reasoning-end", id: "reasoning-0" },
            { type: "text-start", id: "txt-0" },
            { type: "text-delta", id: "txt-0", delta: "Looking. " },
            { type: "text-end", id: "txt-0" },
            { type: "tool-call", toolCallId: "c1", toolName: "read_file", input: "{}" },
          ],
          [
            { type: "text-start", id: "txt-0" },
            { type: "text-delta", id: "txt-0", delta: "Done." },
            { type: "text-end", id: "txt-0" },
          ],
        ),
      ),
      tools: recordingTools(),
      now: fixedClock(),
      newId: sequentialIds(),
    });

    const { events } = await collect(run(agent, { session: session(), prompt: "go" }));

    expect(partsOf(events)).toEqual([
      "reasoning-start 0:0",
      "reasoning-delta 0:0",
      "reasoning-end 0:0",
      "text-start 0:1",
      "text-delta 0:1",
      "text-end 0:1",
      "text-start 1:0",
      "text-delta 1:0",
      "text-end 1:0",
    ]);
  });

  test("a part's end carries its whole text, and encrypted reasoning ends empty", async () => {
    const agent = createAgent({
      model: testModel(
        streamsOf([
          { type: "reasoning-start", id: "rs_1", providerMetadata: { openai: { itemId: "rs_1" } } },
          { type: "reasoning-end", id: "rs_1" },
          { type: "text-start", id: "msg_1" },
          { type: "text-delta", id: "msg_1", delta: "Hello " },
          { type: "text-delta", id: "msg_1", delta: "there." },
          { type: "text-end", id: "msg_1" },
        ]),
      ),
      now: fixedClock(),
      newId: sequentialIds(),
    });

    const { events } = await collect(run(agent, { session: session(), prompt: "hi" }));

    expect(eventsOfType(events, "reasoning-end")[0]?.text).toBe("");
    expect(eventsOfType(events, "text-end")[0]?.text).toBe("Hello there.");
  });

  test("a part the stream breaks off inside still gets its end, before the error", async () => {
    const broken = new MockLanguageModelV4({
      doStream: async () => ({
        stream: new ReadableStream({
          async start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "txt-0" });
            controller.enqueue({ type: "text-delta", id: "txt-0", delta: "half a sen" });
            // An error drops whatever is still queued, so the chunks are read first.
            await new Promise((resolve) => setTimeout(resolve, 20));
            controller.error(new Error("connection reset"));
          },
        }),
      }),
    });
    const agent = createAgent({ model: testModel(broken), now: fixedClock(), newId: sequentialIds() });

    const { types, events, result } = await collect(run(agent, { session: session(), prompt: "hi" }));

    expect(result.reason).toBe("error");
    expect(types.slice(-3)).toEqual(["text-delta", "text-end", "error"]);
    expect(eventsOfType(events, "text-end")[0]?.text).toBe("half a sen");
  });

  /**
   * OpenRouter's completion model streams deltas with no start. The SDK keeps none of it for
   * the history and reports an error instead, so the screen shows none of it either.
   */
  test("a delta that comes without its start ends the run with the SDK's error", async () => {
    const agent = createAgent({
      model: testModel(streamsOf([{ type: "text-delta", id: "a", delta: "no start" }])),
      now: fixedClock(),
      newId: sequentialIds(),
    });

    const { events, records, result } = await collect(run(agent, { session: session(), prompt: "hi" }));

    expect(result.reason).toBe("error");
    expect(eventsOfType(events, "error")[0]?.error.message).toContain("text part a not found");
    expect(partsOf(events)).toEqual([]);
    expect(applyRecords(session(), records, 1).messages.at(-1)?.role).toBe("user");
  });

  test("a request that fails before any answer never says the answer started", async () => {
    const failing = new MockLanguageModelV4({
      doStream: async () => {
        throw new Error("connection refused");
      },
    });
    const agent = createAgent({ model: testModel(failing), now: fixedClock(), newId: sequentialIds() });

    const { types, result } = await collect(run(agent, { session: session(), prompt: "hi" }));

    expect(result.reason).toBe("error");
    expect(types).not.toContain("response-start");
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

    const { types, events } = await collect(
      run(agent, { session: session(), prompt: "read a.txt" }),
    );

    expect(types).toEqual([
      "run-start",
      "step-start",
      "response-start",
      "text-start",
      "text-delta",
      "text-end",
      "tool-input-start",
      "tool-call",
      "step-finish",
      "tool-start",
      "tool-result",
      "step-start",
      "response-start",
      "text-start",
      "text-delta",
      "text-end",
      "step-finish",
      "run-finish",
    ]);

    expect(tools.seen).toEqual([
      { toolCallId: "c1", toolName: "read_file", input: { path: "a.txt" } },
    ]);
    // The last answer alone: "Looking. " belongs to the step that called the tool.
    expect(eventsOfType(events, "run-finish")[0]?.text).toBe("It says hello.");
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

  // A deadlock: each read finishes only once the other has started, so one-at-a-time hangs.
  test("reads the runner lets through run side by side", async () => {
    const started = new Set<string>();
    let openBoth = (): void => undefined;
    const both = new Promise<void>((resolve) => {
      openBoth = resolve;
    });

    const tools: ToolRunner = {
      ...recordingTools(),
      preflight: () => "parallel",
      execute: async (target) => {
        started.add(target.toolCallId);
        if (started.size === 2) openBoth();
        await both;
        return { toolCallId: target.toolCallId, toolName: target.toolName, output: "ok" };
      },
    };
    const { agent } = agentWith(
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
    expect(types.filter((type) => type === "tool-result")).toHaveLength(2);
  });

  test("a call that runs alone is a barrier: what is before it finishes, what is after waits", async () => {
    const log: string[] = [];
    const tools: ToolRunner = {
      ...stubToolRunner({ names: ["read_file", "write_file"] }),
      preflight: (target) => (target.toolName === "read_file" ? "parallel" : "serial"),
      execute: async (target) => {
        log.push(`start ${target.toolCallId}`);
        await Promise.resolve();
        log.push(`end ${target.toolCallId}`);
        return { toolCallId: target.toolCallId, toolName: target.toolName, output: "ok" };
      },
    };
    const { agent } = agentWith(
      [
        {
          toolCalls: [
            { toolCallId: "r1", toolName: "read_file", input: {} },
            { toolCallId: "r2", toolName: "read_file", input: {} },
            { toolCallId: "w", toolName: "write_file", input: {} },
            { toolCallId: "r3", toolName: "read_file", input: {} },
            { toolCallId: "r4", toolName: "read_file", input: {} },
          ],
        },
        { text: "done" },
      ],
      { tools },
    );

    await collect(run(agent, { session: session(), prompt: "go" }));

    expect(log).toEqual([
      "start r1",
      "start r2",
      "end r1",
      "end r2",
      "start w",
      "end w",
      "start r3",
      "start r4",
      "end r3",
      "end r4",
    ]);
  });

  test("the model and the log get results in the order it asked, not the order they finished", async () => {
    let fastDone = (): void => undefined;
    const fastFinished = new Promise<void>((resolve) => {
      fastDone = resolve;
    });

    const tools: ToolRunner = {
      ...recordingTools(),
      preflight: () => "parallel",
      execute: async (target) => {
        if (target.toolCallId === "slow") await fastFinished;
        else fastDone();
        return {
          toolCallId: target.toolCallId,
          toolName: target.toolName,
          output: `${target.toolCallId} output`,
        };
      },
    };
    const { agent, scripted } = agentWith(
      [
        {
          toolCalls: [
            { toolCallId: "slow", toolName: "read_file", input: {} },
            { toolCallId: "fast", toolName: "read_file", input: {} },
          ],
        },
        { text: "done" },
      ],
      { tools },
    );

    const { events, records } = await collect(run(agent, { session: session(), prompt: "go" }));

    // The stream reports completions as they happen …
    expect(eventsOfType(events, "tool-result").map((event) => event.toolCallId)).toEqual([
      "fast",
      "slow",
    ]);

    // … but the answer the model reads, and the log that replays it, follow the call order.
    type ToolMessage = { role: string; content: { toolCallId: string }[] };
    const idsIn = (messages: readonly ToolMessage[]): string[] =>
      messages.find((message) => message.role === "tool")?.content.map((part) => part.toolCallId) ??
      [];

    expect(idsIn(scripted.calls[1] as ToolMessage[])).toEqual(["slow", "fast"]);
    const logged = records.flatMap((record) =>
      record.type === "message" ? [record.message as unknown as ToolMessage] : [],
    );
    expect(idsIn(logged)).toEqual(["slow", "fast"]);
  });

  test("every call is announced as started, the single ones too", async () => {
    const { agent } = agentWith(
      [
        { toolCalls: [{ toolCallId: "c1", toolName: "read_file", input: {} }] },
        { text: "done" },
      ],
      { tools: recordingTools() },
    );

    const { events } = await collect(run(agent, { session: session(), prompt: "go" }));
    expect(eventsOfType(events, "tool-start")).toMatchObject([
      { toolCallId: "c1", toolName: "read_file" },
    ]);
  });
});

describe("tools kept off the list", () => {
  const TAG = "<on_demand_tools>";

  /** A runner whose on-demand names change with each model call, as servers connect. */
  function onDemandRunner(byCall: readonly (readonly string[])[]): ToolRunner {
    const base = recordingTools();
    let asked = 0;
    return {
      ...base,
      onDemandTools: async () => {
        const names = byCall[Math.min(asked, byCall.length - 1)] ?? [];
        asked += 1;
        return names;
      },
    };
  }

  const notices = (messages: readonly unknown[]): string[] =>
    messages
      .map((message) => (message as { content?: unknown }).content)
      .filter((content): content is string => typeof content === "string" && content.startsWith(TAG));

  test("are named in a host message before the first request", async () => {
    const { agent, scripted } = agentWith([{ text: "ok" }], {
      tools: onDemandRunner([["mcp__docs__search"]]),
    });

    const { events, records } = await collect(run(agent, { session: session(), prompt: "hi" }));

    expect(JSON.stringify(scripted.calls[0])).toContain("mcp__docs__search");
    const notice = historyAfter(records).find((message) => notices([message]).length > 0);
    expect(notice?.role).toBe("user");
    expect(notice?.providerOptions).toEqual({ origin: { by: "host" } });
    expect(eventsOfType(events, "delivery")).toHaveLength(1);
    expect(records.some((record) => record.type === "message" && notices([record.message]).length > 0)).toBe(true);
  });

  test("say in their text that the harness sent them, since the model never sees the stamp", async () => {
    const call = (id: string) => ({ toolCallId: id, toolName: "read_file", input: { path: "a" } });
    const { agent } = agentWith([{ toolCalls: [call("c1")] }, { text: "done" }], {
      tools: onDemandRunner([["mcp__docs__search"], []]),
    });

    const { records } = await collect(run(agent, { session: session(), prompt: "hi" }));

    const said = notices(historyAfter(records));
    expect(said).toHaveLength(2);
    for (const notice of said) expect(notice).toContain("This notice comes from the harness, not from the user.");
  });

  test("a tool that appears mid-turn is named at the next step, and only once", async () => {
    const call = (id: string) => ({ toolCallId: id, toolName: "read_file", input: { path: "a" } });
    const { agent, scripted } = agentWith(
      [{ toolCalls: [call("c1")] }, { toolCalls: [call("c2")] }, { text: "done" }],
      { tools: onDemandRunner([[], ["mcp__docs__search"]]) },
    );

    const { records } = await collect(run(agent, { session: session(), prompt: "hi" }));

    expect(JSON.stringify(scripted.calls[0])).not.toContain(TAG);
    expect(JSON.stringify(scripted.calls[1])).toContain("mcp__docs__search");
    expect(notices(historyAfter(records))).toHaveLength(1);
  });

  test("never change the tool list the requests open with", async () => {
    const call = (id: string) => ({ toolCallId: id, toolName: "read_file", input: { path: "a" } });
    const { agent, scripted } = agentWith([{ toolCalls: [call("c1")] }, { text: "done" }], {
      tools: onDemandRunner([[], ["mcp__docs__search"]]),
    });

    await collect(run(agent, { session: session(), prompt: "hi" }));

    expect(JSON.stringify(scripted.requests[1]?.tools)).toBe(JSON.stringify(scripted.requests[0]?.tools));
  });

  test("nothing is said while no tool was ever reachable", async () => {
    const { agent, scripted } = agentWith([{ text: "ok" }], { tools: onDemandRunner([[]]) });

    const { events } = await collect(run(agent, { session: session(), prompt: "hi" }));

    expect(JSON.stringify(scripted.calls[0])).not.toContain(TAG);
    expect(eventsOfType(events, "delivery")).toEqual([]);
  });

  test("a history that already holds the same notice gets no second one", async () => {
    const first = agentWith([{ text: "one" }], { tools: onDemandRunner([["mcp__docs__search"]]) });
    const turn = await collect(run(first.agent, { session: session(), prompt: "hi" }));

    const second = agentWith([{ text: "two" }], { tools: onDemandRunner([["mcp__docs__search"]]) });
    const resumed = createSession("session-1", { messages: historyAfter(turn.records) }, 0);
    const again = await collect(run(second.agent, { session: resumed, prompt: "again" }));

    expect(notices(historyAfter(again.records, resumed))).toHaveLength(1);
  });

  test("a tool that went away is said too", async () => {
    const call = (id: string) => ({ toolCallId: id, toolName: "read_file", input: { path: "a" } });
    const { agent } = agentWith([{ toolCalls: [call("c1")] }, { text: "done" }], {
      tools: onDemandRunner([["mcp__docs__search"], []]),
    });

    const { records } = await collect(run(agent, { session: session(), prompt: "hi" }));

    const said = notices(historyAfter(records));
    expect(said).toHaveLength(2);
    expect(said[1]).toContain("No tools are reachable");
  });
});

describe("instruction files", () => {
  const TAG = "<instruction_files>";
  /** A message's text, from the history (a string) or from a request (parts). */
  const textOf = (message: unknown): string => {
    const content = (message as { content?: unknown }).content;
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content.map((part) => String((part as { text?: unknown }).text ?? "")).join("");
  };
  const said = (messages: readonly unknown[]): string[] =>
    messages.map(textOf).filter((text) => text.startsWith(TAG));

  test("go in a host message before the prompt, never into the system prompt", async () => {
    const { agent, scripted } = agentWith([{ text: "ok" }], { system: "You help.", instructions: "Use bun." });

    const { events, records } = await collect(run(agent, { session: session(), prompt: "hi" }));

    const sent = scripted.calls[0] as { role: string }[];
    expect(sent.map((message) => message.role)).toEqual(["system", "user", "user"]);
    expect(JSON.stringify(sent[0])).not.toContain("Use bun.");
    expect(textOf(sent[2])).toBe("hi");
    expect(textOf(sent[1])).toBe(
      `${TAG}\nThis message comes from the harness, not from the user: the instruction files of the user and of the project. Follow them unless the user says otherwise.\nUse bun.\n</instruction_files>`,
    );
    expect(historyAfter(records)[0]?.providerOptions).toEqual({ origin: { by: "host" } });
    expect(eventsOfType(events, "delivery")).toHaveLength(1);
    await expectResumeContinues(agent, scripted, session(), records);
  });

  test("do not name the session", async () => {
    const { agent } = agentWith([{ text: "ok" }], { instructions: "Use bun." });
    const { records } = await collect(run(agent, { session: session(), prompt: "fix the build" }));
    expect(advanceStats(emptyStats, records).title).toBe("fix the build");
  });

  test("a history that already holds the same text gets no second copy", async () => {
    const first = agentWith([{ text: "one" }], { instructions: "Use bun." });
    const turn = await collect(run(first.agent, { session: session(), prompt: "hi" }));

    const second = agentWith([{ text: "two" }], { instructions: "Use bun." });
    const resumed = createSession("session-1", { messages: historyAfter(turn.records) }, 0);
    const again = await collect(run(second.agent, { session: resumed, prompt: "again" }));

    expect(said(historyAfter(again.records, resumed))).toHaveLength(1);
  });

  test("a changed file sends the new text, which says it replaces the old", async () => {
    const first = agentWith([{ text: "one" }], { instructions: "Use bun." });
    const turn = await collect(run(first.agent, { session: session(), prompt: "hi" }));

    const second = agentWith([{ text: "two" }], { instructions: "Use npm." });
    const resumed = createSession("session-1", { messages: historyAfter(turn.records) }, 0);
    const again = await collect(run(second.agent, { session: resumed, prompt: "again" }));

    const all = said(historyAfter(again.records, resumed));
    expect(all).toHaveLength(2);
    expect(all[1]).toContain("These replace every instruction file given earlier");
    expect(lastInstructions(historyAfter(again.records, resumed))).toBe("Use npm.");
  });

  test("a compaction that drops them sends them again before the next request", async () => {
    const compactor: Compactor = {
      async maybeCompact({ messages }) {
        return lastInstructions(messages) === undefined
          ? null
          : {
              summary: "earlier talk",
              keptMessages: 1,
              droppedMessages: messages.length - 1,
              tokensBefore: 900,
              tokensAfter: 40,
              usage: {},
            };
      },
    };
    const { agent, scripted } = agentWith([{ text: "ok" }], { instructions: "Use bun.", compactor });

    const { records } = await collect(run(agent, { session: session(), prompt: "hi" }));

    const sent = scripted.calls[0] as unknown[];
    expect(sent.map(textOf)[0]).toContain("compacted away");
    expect(sent.map(textOf).slice(1)).toEqual(["hi", said(sent)[0] ?? "missing"]);
    // The history a reload projects is the one the request was built from.
    expect(historyAfter(records).slice(0, 3).map(textOf)).toEqual(sent.map(textOf));
    expect(said(sent)[0]).not.toContain("These replace");
  });

  test("none given, nothing said", async () => {
    const { agent, scripted } = agentWith([{ text: "ok" }]);
    await collect(run(agent, { session: session(), prompt: "hi" }));
    expect(JSON.stringify(scripted.calls[0])).not.toContain(TAG);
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

  /**
   * The SDK writes its own error result for a call it judged invalid, and the
   * registry answers the same id. Anthropic rejects two results for one call,
   * and the log kept both, so the session stayed broken on every resume.
   */
  test("a call the SDK judged invalid gets one answer, not two", async () => {
    const resultsFor = (messages: readonly unknown[]): string[] =>
      (messages as { role: string; content: { toolCallId?: string }[] }[])
        .filter((message) => message.role === "tool")
        .flatMap((message) => message.content.map((part) => part.toolCallId ?? ""));

    for (const call of [
      { toolCallId: "c1", toolName: "read_files", input: {} },
      { toolCallId: "c1", toolName: "read_file", input: 42 },
    ]) {
      const { agent, scripted } = agentWith([{ toolCalls: [call] }, { text: "sorry" }], {
        tools: recordingTools(),
      });
      const { records } = await collect(run(agent, { session: session(), prompt: "go" }));

      expect(resultsFor(scripted.calls[1] as unknown[])).toEqual(["c1"]);
      expect(resultsFor(historyAfter(records))).toEqual(["c1"]);
    }
  });
});

describe("records as events", () => {
  test("leave in the order the run made them, each before the event that follows it", async () => {
    const { agent } = agentWith(
      [
        { toolCalls: [{ toolCallId: "c1", toolName: "read_file", input: {} }] },
        { text: "done" },
      ],
      { tools: recordingTools("contents") },
    );

    const seen: AgentEvent[] = [];
    for await (const event of run(agent, { session: session(), prompt: "read" })) seen.push(event);

    const landmarks = ["run-start", "step-start", "step-finish", "tool-result", "run-finish"];
    const lines = seen.flatMap((event) =>
      event.type === "record"
        ? [`record ${event.record.type}`]
        : landmarks.includes(event.type)
          ? [event.type]
          : [],
    );
    expect(lines).toEqual([
      "run-start", // first, always: a script takes the session's id from it
      "record meta",
      "record message", // the prompt
      "step-start",
      "record usage",
      "record message", // the call, before the step is said to be over
      "step-finish",
      "tool-result",
      "record message", // its result, before the next request goes out
      "step-start",
      "record usage",
      "record message",
      "step-finish",
      "record finish", // before the last event, for a host that stops reading there
      "run-finish",
    ]);
  });
});

describe("a host that stops reading", () => {
  test("ends the run: the model's request is aborted", async () => {
    let cancelled = false;
    const writing = new MockLanguageModelV4({
      doStream: async (options: { abortSignal?: AbortSignal }) => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            controller.enqueue({ type: "text-start", id: "t" });
            controller.enqueue({ type: "text-delta", id: "t", delta: "still writing" });
            options.abortSignal?.addEventListener("abort", () => {
              cancelled = true;
            });
          },
        }),
      }),
    });
    const agent = createAgent({ model: testModel(writing), now: fixedClock(), newId: sequentialIds() });

    for await (const event of run(agent, { session: session(), prompt: "go" })) {
      if (event.type === "text-delta") break;
    }

    expect(cancelled).toBe(true);
  });

  test("ends the run: a tool still running is told to stop", async () => {
    let stopped = false;
    const waiting: ToolRunner = {
      ...recordingTools(),
      execute: (call, context) =>
        new Promise((resolve) => {
          context.signal.addEventListener("abort", () => {
            stopped = true;
            resolve({ toolCallId: call.toolCallId, toolName: call.toolName, output: "stopped" });
          });
        }),
    };
    const { agent } = agentWith([{ toolCalls: [{ toolCallId: "c1", toolName: "read_file", input: {} }] }], {
      tools: waiting,
    });

    for await (const event of run(agent, { session: session(), prompt: "go" })) {
      if (event.type === "tool-start") break;
    }

    expect(stopped).toBe(true);
  });

  test("leaves the host's own signal as it was", async () => {
    const host = new AbortController();
    const { agent } = agentWith([{ text: "a long answer" }]);

    for await (const event of run(agent, { session: session(), prompt: "go" }, { signal: host.signal })) {
      if (event.type === "text-delta") break;
    }

    expect(host.signal.aborted).toBe(false);
  });
});

describe("a history a stopped run left behind", () => {
  // The process ended after the step that asked for the call and before its result.
  function stopped() {
    return {
      ...session(),
      messages: [
        userMessage("read it"),
        {
          role: "assistant" as const,
          content: [
            { type: "tool-call" as const, toolCallId: "c1", toolName: "read_file", input: {} },
          ],
        },
      ],
    };
  }

  test("gets its calls answered before the new prompt, or every provider rejects it", async () => {
    const { agent, scripted } = agentWith([{ text: "looking again" }]);
    const start = stopped();

    const { records } = await collect(run(agent, { session: start, prompt: "carry on" }));

    const sent = scripted.calls[0] as { role: string }[];
    expect(sent.map((message) => message.role)).toEqual(["user", "assistant", "tool", "user"]);
    expect(JSON.stringify(sent[2])).toContain("read_file was interrupted");
    await expectResumeContinues(agent, scripted, start, records);
  });

  test("is answered once: the next run finds the answer in the log", async () => {
    const { agent } = agentWith([{ text: "one" }, { text: "two" }]);
    const first = await collect(run(agent, { session: stopped(), prompt: "carry on" }));
    const resumed = applyRecords(stopped(), first.records, 1);

    const second = await collect(run(agent, { session: resumed, prompt: "and now" }));

    const answers = (messages: readonly { role: string }[]) =>
      messages.filter((message) => message.role === "tool");
    expect(answers(historyAfter(second.records, resumed))).toHaveLength(1);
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

  test("a run cut at the step limit ends with what its last step said", async () => {
    const { agent } = agentWith(
      [
        { text: "First. ", toolCalls: [{ toolCallId: "c1", toolName: "read_file", input: {} }] },
        { text: "Second. ", toolCalls: [{ toolCallId: "c2", toolName: "read_file", input: {} }] },
      ],
      { tools: recordingTools(), maxSteps: 2 },
    );

    const { events, result } = await collect(run(agent, { session: session(), prompt: "go" }));

    expect(result.reason).toBe("max-steps");
    expect(eventsOfType(events, "run-finish")[0]?.text).toBe("Second. ");
  });

  test("a last step that only called a tool leaves the text empty", async () => {
    const { agent } = agentWith(
      [
        { text: "First. ", toolCalls: [{ toolCallId: "c1", toolName: "read_file", input: {} }] },
        { toolCalls: [{ toolCallId: "c2", toolName: "read_file", input: {} }] },
      ],
      { tools: recordingTools(), maxSteps: 2 },
    );

    const { events } = await collect(run(agent, { session: session(), prompt: "go" }));

    expect(eventsOfType(events, "run-finish")[0]?.text).toBe("");
  });

  test("a custom stop condition ends the run as stopped, not as out of steps", async () => {
    const { agent } = agentWith(
      [{ toolCalls: [{ toolCallId: "c1", toolName: "read_file", input: {} }] }],
      { tools: recordingTools(), maxSteps: 10, stopWhen: hasToolCall("read_file") },
    );

    const { types, result } = await collect(run(agent, { session: session(), prompt: "go" }));
    expect(result.reason).toBe("stop");
    expect(types.filter((type) => type === "step-start")).toHaveLength(1);
  });

  test("an agent remade with a higher step limit runs to that limit", async () => {
    const readCall = (id: string) => ({ toolCalls: [{ toolCallId: id, toolName: "read_file", input: {} }] });
    const { agent } = agentWith([readCall("c1"), readCall("c2"), { text: "done" }], {
      tools: recordingTools(),
      maxSteps: 1,
    });
    const raised = createAgent({ ...agent, maxSteps: 3 });

    const { types, result } = await collect(run(raised, { session: session(), prompt: "go" }));
    expect(result.reason).toBe("stop");
    expect(types.filter((type) => type === "step-start")).toHaveLength(3);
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

    const { records } = await collect(run(agent, { session: session(), prompt: "read a.txt" }));

    expect(records.map((record) => record.type)).toEqual([
      "meta", // which model is writing from here on
      "message", // the user prompt
      "usage",
      "message", // the assistant turn that called the tool
      "message", // the tool results
      "usage",
      "message", // the closing answer
      "finish", // how it ended, for a replay to draw
    ]);
  });

  test("names the model that wrote the turn, and stops repeating itself", async () => {
    const { agent } = agentWith([{ text: "one" }], { model: { ref: "cheap" } });
    const start = session();

    const first = await collect(run(agent, { session: start, prompt: "hi" }));
    expect(undated(first.records[0])).toEqual({
      type: "meta",
      meta: { model: "vendor/model", provider: "stub", profile: "cheap" },
    });
    expect(applyRecords(start, first.records).meta).toMatchObject({ profile: "cheap" });

    // Second turn of the same session: the identity did not change, so the log
    // gains nothing. Without this the record would repeat once per turn.
    const next = applyRecords(start, first.records);
    const second = await collect(run(agent, { session: next, prompt: "again" }));
    expect(second.records.map((record) => record.type)).not.toContain("meta");
  });

  test("a session resumed with another model records the switch", async () => {
    const first = agentWith([{ text: "one" }], { model: { ref: "cheap" } });
    const start = session();
    const before = await collect(run(first.agent, { session: start, prompt: "hi" }));

    const { agent: other } = agentWith([{ text: "two" }], { model: { modelId: "vendor/other" } });
    const resumed = applyRecords(start, before.records);
    const after = await collect(run(other, { session: resumed, prompt: "again" }));

    // The moment the model changes is also the moment the prompt cache resets,
    // so it has to be visible in the log rather than inferred afterwards.
    expect(undated(after.records[0])).toEqual({
      type: "meta",
      meta: { model: "vendor/other", provider: "stub", profile: null },
    });

    // Found by running it: meta records merge key by key, so a profile that is
    // simply left out keeps standing next to a model it never ran on.
    expect(applyRecords(resumed, after.records).meta.profile).toBeNull();
  });

  test("a run resumed from the records sends the history the run lived", async () => {
    const { agent, scripted } = agentWith(
      [
        { toolCalls: [{ toolCallId: "c1", toolName: "read_file", input: {} }] },
        { text: "done" },
      ],
      { tools: recordingTools() },
    );

    const start = session();
    const { records } = await collect(run(agent, { session: start, prompt: "go" }));

    await expectResumeContinues(agent, scripted, start, records);
  });

  test("usage records add up to the run's total", async () => {
    const { agent } = agentWith([
      { text: "hi", inputTokens: 10, outputTokens: 4 },
    ]);

    const { result, records } = await collect(run(agent, { session: session(), prompt: "hi" }));
    const usageRecords = records.filter((record) => record.type === "usage");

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
    const { types, events, records } = await collect(run(agent, { session: seeded, prompt: "next" }));

    expect(types).toEqual([
      "run-start",
      "step-start",
      "compaction",
      "response-start",
      "text-start",
      "text-delta",
      "text-end",
      "step-finish",
      "run-finish",
    ]);
    expect(eventsOfType(events, "compaction")[0]?.droppedMessages).toBe(1);
    expect(JSON.stringify(scripted.calls[0])).toContain("we were reading files");
    expect(JSON.stringify(scripted.calls[0])).not.toContain("old talk");
    const history = historyAfter(records, seeded);
    expect(JSON.stringify(history[0])).toContain("compacted away");
    // summary + the prompt that survived + the assistant's reply
    expect(history).toHaveLength(3);
  });

  test("writes a compaction record and bills the summary to the session", async () => {
    const { agent, scripted } = agentWith([{ text: "ok", inputTokens: 5, outputTokens: 1 }], {
      compactor: fakeCompactor(),
    });

    const seeded = createSession("session-1", { messages: [userMessage("old talk")] }, 0);
    const { result, records } = await collect(run(agent, { session: seeded, prompt: "next" }));

    const compaction = records.find((record) => record.type === "compaction");
    expect(compaction).toMatchObject({ keptMessages: 1, droppedMessages: 1 });
    expect(result.usage.inputTokens).toBe(35);
    await expectResumeContinues(agent, scripted, seeded, records);
  });

  test("passes the run's model, which carries its window and prices, with the history", async () => {
    const seen: CompactionInput[] = [];
    const compactor: Compactor = {
      async maybeCompact(input) {
        seen.push(input);
        return null;
      },
    };
    const { agent } = agentWith([{ text: "ok" }], {
      model: { contextLimit: 64_000, pricing: { input: 3, output: 15 } },
      compactor,
    });

    await collect(run(agent, { session: session(), prompt: "hi" }));

    expect(seen[0]?.model).toBe(agent.model);
    expect(seen[0]?.model.contextLimit).toBe(64_000);
  });

  test("a compactor with no window to measure against says so once, and is never asked", async () => {
    let asked = 0;
    const compactor: Compactor = {
      async maybeCompact() {
        asked += 1;
        return null;
      },
    };
    // Built here, not by `agentWith`, which gives an agent with a compactor a window.
    const scripted = scriptedModel([
      { toolCalls: [{ toolCallId: "c1", toolName: "read_file", input: { path: "a.ts" } }] },
      { text: "done" },
    ]);
    const agent = createAgent({
      model: testModel(scripted.model, { ref: "local:small" }),
      compactor,
      tools: stubToolRunner({ output: "contents" }),
      now: fixedClock(),
      newId: sequentialIds(),
    });

    const { events, result } = await collect(run(agent, { session: session(), prompt: "hi" }));

    expect(result.reason).toBe("stop");
    expect(asked).toBe(0);
    const failed = eventsOfType(events, "compaction-failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]?.error.code).toBe("compaction/unknown-window");
    expect(failed[0]?.error.message).toContain("local:small");
  });

  test("a summary the run's model wrote says so in the event", async () => {
    const compactor: Compactor = {
      async maybeCompact({ messages }) {
        return {
          summary: "earlier",
          keptMessages: 1,
          droppedMessages: messages.length - 1,
          tokensBefore: 900,
          tokensAfter: 40,
          usage: {},
          fellBack: "the summariser had no room",
        };
      },
    };
    const { agent } = agentWith([{ text: "ok" }], { compactor });
    const seeded = createSession("session-1", { messages: [userMessage("old talk")] }, 0);

    const { events } = await collect(run(agent, { session: seeded, prompt: "next" }));

    expect(eventsOfType(events, "compaction")[0]?.fellBack).toBe("the summariser had no room");
  });

  test("a summary refused for being cut off leaves the history whole, and is still billed", async () => {
    const compactor: Compactor = {
      async maybeCompact({ onStart }) {
        onStart?.();
        throw new AgentError("compaction/truncated", "The summary was cut off.", {
          details: { usage: { inputTokens: 30, outputTokens: 10 } },
        });
      },
    };
    const { agent, scripted } = agentWith([{ text: "ok", inputTokens: 5, outputTokens: 1 }], { compactor });
    const seeded = createSession("session-1", { messages: [userMessage("old talk")] }, 0);

    const { types, events, records, result } = await collect(run(agent, { session: seeded, prompt: "next" }));

    expect(types.slice(0, 4)).toEqual(["run-start", "step-start", "compaction-start", "compaction-failed"]);
    expect(eventsOfType(events, "compaction-failed")[0]?.error.code).toBe("compaction/truncated");
    expect(records.some((record) => record.type === "compaction")).toBe(false);
    expect(JSON.stringify(scripted.calls[0])).toContain("old talk");
    expect(result.reason).toBe("stop");
    expect(result.usage.inputTokens).toBe(35);
  });

  test("no compactor means no compaction events at all", async () => {
    const { agent } = agentWith([{ text: "hi" }]);
    const { types } = await collect(run(agent, { session: session(), prompt: "hi" }));
    expect(types).not.toContain("compaction");
  });

  /** It used to throw out of run(), before any record was returned to be saved. */
  test("a summary that fails leaves the turn going, uncompacted", async () => {
    const failing: Compactor = {
      async maybeCompact() {
        throw new Error("429 Too Many Requests");
      },
    };
    const { agent } = agentWith([{ text: "carrying on" }], { compactor: failing });

    const { events, records, result } = await collect(run(agent, { session: session(), prompt: "next" }));

    expect(result.reason).toBe("stop");
    expect(eventsOfType(events, "run-finish")[0]?.text).toBe("carrying on");
    expect(records.some((record) => record.type === "compaction")).toBe(false);
    expect(records.filter((record) => record.type === "message")).toHaveLength(2);
  });

  /** A compactor that starts writing, then does what `finish` says. */
  const startsThen = (finish: () => Promise<Awaited<ReturnType<Compactor["maybeCompact"]>>>): Compactor => ({
    async maybeCompact({ onStart }) {
      onStart?.();
      return finish();
    },
  });

  test("a summary being written is announced before it lands", async () => {
    const compactor = startsThen(async () => ({
      summary: "we were reading files",
      keptMessages: 1,
      droppedMessages: 1,
      tokensBefore: 900,
      tokensAfter: 40,
      usage: {},
    }));
    const { agent } = agentWith([{ text: "carrying on" }], { compactor });

    const seeded = createSession("session-1", { messages: [userMessage("old talk")] }, 0);
    const { types } = await collect(run(agent, { session: seeded, prompt: "next" }));

    expect(types.slice(0, 4)).toEqual(["run-start", "step-start", "compaction-start", "compaction"]);
  });

  /** Whatever a front end draws on the start, one of these two takes it down. */
  test("every start ends, also when the summary fails or comes back empty", async () => {
    for (const compactor of [
      startsThen(async () => {
        throw new Error("503 Service Unavailable");
      }),
      startsThen(async () => null),
    ]) {
      const { agent } = agentWith([{ text: "carrying on" }], { compactor });
      const { types, events } = await collect(run(agent, { session: session(), prompt: "next" }));

      expect(types.slice(0, 4)).toEqual([
        "run-start",
        "step-start",
        "compaction-start",
        "compaction-failed",
      ]);
      expect(eventsOfType(events, "compaction-failed")[0]?.error.message).not.toBe("");
      expect(eventsOfType(events, "run-finish")[0]?.text).toBe("carrying on");
    }
  });

  test("a compactor that never calls onStart still works, just without the start", async () => {
    const { agent } = agentWith([{ text: "carrying on" }], { compactor: fakeCompactor() });
    const seeded = createSession("session-1", { messages: [userMessage("old talk")] }, 0);
    const { types } = await collect(run(agent, { session: seeded, prompt: "next" }));
    expect(types).not.toContain("compaction-start");
    expect(types).toContain("compaction");
  });

  test("Esc during the summary ends the turn, keeping what it already did", async () => {
    const controller = new AbortController();
    let calls = 0;
    const cancelledMidway: Compactor = {
      async maybeCompact() {
        calls += 1;
        if (calls === 1) return null;
        controller.abort();
        throw new DOMException("The operation was aborted.", "AbortError");
      },
    };
    const { agent } = agentWith(
      [{ toolCalls: [{ toolCallId: "c1", toolName: "write_file", input: {} }] }, { text: "never" }],
      { compactor: cancelledMidway, tools: stubToolRunner({ names: ["write_file"] }) },
    );

    const { result, types, records } = await collect(
      run(agent, { session: session(), prompt: "go" }, { signal: controller.signal }),
    );

    expect(result.reason).toBe("aborted");
    expect(types.at(-1)).toBe("error");
    // The prompt, the call and its result: everything that already touched the disk.
    const messages = records.filter((record) => record.type === "message");
    expect(messages.map((record) => record.message.role)).toEqual(["user", "assistant", "tool"]);
  });
});

describe("prompt caching", () => {
  test("cache counters survive the trip into usage, events and records", async () => {
    const { agent } = agentWith([
      { text: "hi", inputTokens: 100, outputTokens: 5, cacheReadTokens: 80, cacheWriteTokens: 20 },
    ]);

    const { events, result, records } = await collect(run(agent, { session: session(), prompt: "hi" }));

    expect(eventsOfType(events, "run-finish")[0]?.usage).toMatchObject({
      cacheReadTokens: 80,
      cacheWriteTokens: 20,
    });
    expect(result.usage.cacheReadTokens).toBe(80);
    // The log carries them too, or `sessions show` would report a bill that
    // silently omits the cheap tokens.
    const usageRecords = records.filter((record) => record.type === "usage");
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
    // without a single error message.
    expect(after.length).toBeGreaterThan(before.length);
    expect(after.slice(0, before.length)).toEqual(before);
    expect(second?.tools).toEqual(first?.tools);
  });
});

/**
 * Each answer carries the effort it was produced at — a factory places
 * later changes from those stamps — and the session remembers the level, beside
 * the model's identity and never in it: an identity change sends a fresh
 * prompt, which is exactly what an effort change must not do.
 */
describe("effort", () => {
  const stamps = (messages: readonly unknown[]): unknown[] =>
    messages.map((message) => (message as { providerOptions?: { turn?: unknown } }).providerOptions?.turn);

  test("each answer is stamped with the level it ran at, and nothing else is", async () => {
    const { agent, scripted } = agentWith(
      [{ toolCalls: [{ toolCallId: "c1", toolName: "read_file", input: {} }] }, { text: "done" }],
      { tools: recordingTools(), model: { settings: { reasoning: "high" } } },
    );

    const { records } = await collect(run(agent, { session: session(), prompt: "go" }));

    expect(stamps(historyAfter(records))).toEqual([undefined, { effort: "high" }, undefined, { effort: "high" }]);
    await expectResumeContinues(agent, scripted, session(), records);
  });

  test("no choice, no stamp", async () => {
    const { agent } = agentWith([{ text: "done" }], { model: { settings: { reasoning: "provider-default" } } });
    const { records } = await collect(run(agent, { session: session(), prompt: "go" }));
    expect(stamps(historyAfter(records))).toEqual([undefined, undefined]);
  });

  test("the session remembers the level, once, beside the identity", async () => {
    const { agent } = agentWith([{ text: "one" }, { text: "two" }], {
      model: { settings: { reasoning: "high" } },
    });
    const first = await collect(run(agent, { session: session(), prompt: "hi" }));

    expect(first.records.map(undated)).toContainEqual({ type: "meta", meta: { reasoning: "high" } });
    const resumed = applyRecords(session(), first.records);
    expect(resumed.meta).toMatchObject({ model: "vendor/model", reasoning: "high" });

    const second = await collect(run(agent, { session: resumed, prompt: "again" }));
    expect(second.records.map((record) => record.type)).not.toContain("meta");
  });

  test("a change of effort keeps the prompt the session was sent", async () => {
    const before = agentWith([{ text: "hi" }], {
      system: "Today: 2026-09-24",
      model: { settings: { reasoning: "high" } },
    });
    const { records } = await collect(run(before.agent, { session: session(), prompt: "hi" }));
    const resumed = applyRecords(session(), records);

    const { agent, scripted } = agentWith([{ text: "again" }], {
      system: "Today: 2026-09-25",
      model: { settings: { reasoning: "low" } },
    });
    const after = await collect(run(agent, { session: resumed, prompt: "again" }));

    const system = (scripted.calls[0] as { role: string; content: unknown }[]).find(
      (part) => part.role === "system",
    )?.content;
    expect(system).toBe("Today: 2026-09-24");
    expect(after.records.map(undated)).toContainEqual({ type: "meta", meta: { reasoning: "low" } });
    expect(after.records.some((record) => record.type === "system")).toBe(false);
  });

  test("going back to no choice is remembered as null, not left standing", async () => {
    const before = agentWith([{ text: "hi" }], { model: { settings: { reasoning: "high" } } });
    const { records } = await collect(run(before.agent, { session: session(), prompt: "hi" }));
    const resumed = applyRecords(session(), records);

    const { agent } = agentWith([{ text: "again" }]);
    const after = await collect(run(agent, { session: resumed, prompt: "again" }));
    expect(applyRecords(resumed, after.records).meta.reasoning).toBeNull();
  });
});

/**
 * The host rebuilds its prompt on every start, and the prompt carries the date
 * and a directory listing. Sent as rebuilt, a resume the next day misses the
 * cache for the whole history.
 */
describe("a session keeps the system prompt it was sent", () => {
  const systemOf = (prompt: unknown): unknown =>
    (prompt as { role: string; content: unknown }[]).find((part) => part.role === "system")?.content;

  async function yesterday() {
    const { agent } = agentWith([{ text: "hi" }], { system: "Today: 2026-09-24" });
    const { records } = await collect(run(agent, { session: session(), prompt: "hi" }));
    return { records, resumed: applyRecords(session(), records, 1) };
  }

  test("a new session records the prompt it sent", async () => {
    const { records, resumed } = await yesterday();
    expect(records.map(undated)).toContainEqual({ type: "system", text: "Today: 2026-09-24" });
    expect(resumed.system).toBe("Today: 2026-09-24");
  });

  test("a resumed session sends the stored prompt, not the one just built", async () => {
    const { resumed } = await yesterday();
    const { agent, scripted } = agentWith([{ text: "again" }], { system: "Today: 2026-09-25" });

    const { records } = await collect(run(agent, { session: resumed, prompt: "again" }));

    expect(systemOf(scripted.calls[0])).toBe("Today: 2026-09-24");
    expect(records.some((record) => record.type === "system")).toBe(false);
  });

  test("another model gets the fresh prompt, because its cache starts empty anyway", async () => {
    const { resumed } = await yesterday();
    const { agent, scripted } = agentWith([{ text: "again" }], {
      system: "Today: 2026-09-25",
      model: { modelId: "vendor/other" },
    });

    const { records } = await collect(run(agent, { session: resumed, prompt: "again" }));

    expect(systemOf(scripted.calls[0])).toBe("Today: 2026-09-25");
    expect(records.map(undated)).toContainEqual({ type: "system", text: "Today: 2026-09-25" });
  });

  test("a compaction switches to the fresh prompt, since the prefix is rewritten anyway", async () => {
    const { resumed } = await yesterday();
    const compactor: Compactor = {
      async maybeCompact() {
        return {
          summary: "earlier",
          keptMessages: 1,
          droppedMessages: 1,
          tokensBefore: 900,
          tokensAfter: 40,
          usage: {},
        };
      },
    };
    const { agent, scripted } = agentWith([{ text: "again" }], {
      system: "Today: 2026-09-25",
      compactor,
    });

    const { records } = await collect(run(agent, { session: resumed, prompt: "again" }));

    expect(systemOf(scripted.calls[0])).toBe("Today: 2026-09-25");
    expect(applyRecords(resumed, records, 2).system).toBe("Today: 2026-09-25");
  });
});

describe("how a run ends, for a replay to draw", () => {
  test("the run's length is one reading, kept by the event and the record alike", async () => {
    const { agent } = agentWith(
      [
        { toolCalls: [{ toolCallId: "c1", toolName: "read_file", input: { path: "a.txt" } }] },
        { text: "done" },
      ],
      { tools: recordingTools(), now: fixedClock(1_000, 250) },
    );

    const { events, records } = await collect(run(agent, { session: session(), prompt: "read" }));

    const live = eventsOfType(events, "run-finish")[0]?.durationMs;
    const kept = records.at(-1);
    expect(live).toBeGreaterThan(0);
    expect(kept).toMatchObject({ type: "finish", reason: "stop", durationMs: live });
  });

  test("a cancelled run still records how long it ran", async () => {
    const controller = new AbortController();
    controller.abort();
    const { agent } = agentWith([{ text: "never" }], { now: fixedClock(1_000, 250) });

    const { records } = await collect(
      run(agent, { session: session(), prompt: "hi" }, { signal: controller.signal }),
    );

    const kept = records.at(-1);
    expect(kept?.type === "finish" ? kept.durationMs : undefined).toBeGreaterThan(0);
  });

  test("an error is recorded with the finish", async () => {
    const controller = new AbortController();
    controller.abort();
    const { agent } = agentWith([{ text: "never" }]);

    const { records } = await collect(
      run(agent, { session: session(), prompt: "hi" }, { signal: controller.signal }),
    );

    expect(records.at(-1)).toMatchObject({
      type: "finish",
      reason: "aborted",
      error: { code: "run/aborted" },
    });
  });

  test("what a write did is recorded beside the result, and never sent to the model", async () => {
    const change = { path: "a.txt", startLine: 1, before: "old", after: "SECRET-DIFF" };
    const tools: ToolRunner = {
      ...recordingTools("written"),
      execute: async (call) => ({
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        output: "written",
        change,
      }),
    };
    const { agent, scripted } = agentWith(
      [
        { toolCalls: [{ toolCallId: "c1", toolName: "read_file", input: { path: "a.txt" } }] },
        { text: "done" },
      ],
      { tools },
    );

    const { events, records } = await collect(run(agent, { session: session(), prompt: "edit" }));

    expect(records.map(undated)).toContainEqual({ type: "change", toolCallId: "c1", change });
    expect(eventsOfType(events, "tool-result")[0]?.change).toEqual(change);
    expect(JSON.stringify(scripted.calls[1])).not.toContain("SECRET-DIFF");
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

/**
 * L2 — what the loop reads out of `finish-step`.
 *
 * The counters were always there; what is new is that the same part carries the
 * provider's own bookkeeping, so both arrive by one route instead of the usage
 * coming from an awaited promise and the metadata from nowhere.
 */
describe("cost and context", () => {
  const prices = { input: 3, output: 15 };

  test("estimates from the injected prices, and says the number is an estimate", async () => {
    const { agent } = agentWith([{ text: "hi", inputTokens: 1_000, outputTokens: 100 }], {
      model: { pricing: prices },
    });

    const { events, result } = await collect(run(agent, { session: session(), prompt: "hi" }));

    // 1000 fresh input × 3 + 100 output × 15
    expect(result.usage.costMicros).toBe(4_500);
    expect(result.usage.costSource).toBe("estimate");
    expect(eventsOfType(events, "run-finish")[0]?.usage.costMicros).toBe(4_500);
  });

  test("the provider's own figure wins over prices set to something else", async () => {
    const { agent } = agentWith(
      [
        {
          text: "hi",
          inputTokens: 1_000,
          outputTokens: 100,
          providerMetadata: { openrouter: { usage: { cost: 0.02 } } },
        },
      ],
      { model: { pricing: prices } },
    );

    const { result } = await collect(run(agent, { session: session(), prompt: "hi" }));

    // Deliberately not 4_500: with the same number on both sides this test
    // would pass whichever route the code took.
    expect(result.usage.costMicros).toBe(20_000);
    expect(result.usage.costSource).toBe("provider");
  });

  test("no prices means no cost, all the way into the log", async () => {
    const { agent } = agentWith([{ text: "hi", inputTokens: 10, outputTokens: 2 }]);

    const { result, records } = await collect(run(agent, { session: session(), prompt: "hi" }));

    expect(result.usage.costMicros).toBeUndefined();
    expect(result.usage.costSource).toBeUndefined();
    const usageRecords = records.filter((record) => record.type === "usage");
    expect(usageRecords[0]).toMatchObject({ usage: { inputTokens: 10 } });
    const [first] = usageRecords;
    expect(first?.type === "usage" ? first.usage.costMicros : "no record").toBeUndefined();
  });

  test("a run mixing an invoice with a guess reports a guess", async () => {
    const { agent } = agentWith(
      [
        {
          toolCalls: [{ toolCallId: "call-1", toolName: "tool", input: {} }],
          inputTokens: 100,
          outputTokens: 10,
          providerMetadata: { openrouter: { usage: { cost: 0.001 } } },
        },
        { text: "done", inputTokens: 200, outputTokens: 20 },
      ],
      { tools: recordingTools(), model: { pricing: prices } },
    );

    const { result } = await collect(run(agent, { session: session(), prompt: "hi" }));

    expect(result.usage.costSource).toBe("estimate");
    expect(result.usage.costMicros).toBe(1_000 + (200 * 3 + 20 * 15));
  });

  test("step-finish carries this step alone beside the running total", async () => {
    const { agent } = agentWith(
      [
        {
          toolCalls: [{ toolCallId: "call-1", toolName: "tool", input: {} }],
          inputTokens: 100,
          outputTokens: 10,
        },
        { text: "done", inputTokens: 200, outputTokens: 20 },
      ],
      { tools: recordingTools() },
    );

    const { events } = await collect(run(agent, { session: session(), prompt: "hi" }));
    const steps = eventsOfType(events, "step-finish");

    expect(steps[0]?.stepUsage.inputTokens).toBe(100);
    expect(steps[1]?.stepUsage.inputTokens).toBe(200);
    // The total keeps meaning what it always meant.
    expect(steps[1]?.usage.inputTokens).toBe(300);
  });

  test("an agent remade with another model is billed at that model's prices, against its window", async () => {
    const { agent: first } = agentWith([{ text: "hi" }], { model: { contextLimit: 1_000_000, pricing: prices } });
    const cheap = scriptedModel([{ text: "hi", inputTokens: 1_000, outputTokens: 100 }]);
    const next = createAgent({
      ...first,
      model: testModel(cheap.model, { modelId: "vendor/cheap", contextLimit: 32_000, pricing: { input: 1, output: 2 } }),
    });

    const { events, result } = await collect(run(next, { session: session(), prompt: "hi" }));

    expect(eventsOfType(events, "run-start")[0]?.contextLimit).toBe(32_000);
    // 1000 fresh input × 1 + 100 output × 2, not the first model's 4_500.
    expect(result.usage.costMicros).toBe(1_200);
  });

  test("run-start carries the window when the host knows it, and nothing when it does not", async () => {
    const { agent } = agentWith([{ text: "hi" }], { model: { contextLimit: 128_000 } });
    const { events } = await collect(run(agent, { session: session(), prompt: "hi" }));
    expect(eventsOfType(events, "run-start")[0]?.contextLimit).toBe(128_000);

    const { agent: blind } = agentWith([{ text: "hi" }]);
    const { events: without } = await collect(run(blind, { session: session(), prompt: "hi" }));
    expect(eventsOfType(without, "run-start")[0]?.contextLimit).toBeUndefined();
  });

  test("records which upstream served the turn, and only when it changes", async () => {
    const { agent } = agentWith(
      [
        {
          toolCalls: [{ toolCallId: "call-1", toolName: "tool", input: {} }],
          providerMetadata: { openrouter: { provider: "Fireworks" } },
        },
        { text: "done", providerMetadata: { openrouter: { provider: "Fireworks" } } },
      ],
      { tools: recordingTools() },
    );

    const { records } = await collect(run(agent, { session: session(), prompt: "hi" }));
    const routed = records.filter(
      (record) => record.type === "meta" && "routedProvider" in record.meta,
    );

    // One record, not one per step: this exists to answer "why did the cache
    // miss", and a line repeated every turn answers nothing.
    expect(routed).toHaveLength(1);
    expect(routed[0]).toMatchObject({ meta: { routedProvider: "Fireworks" } });
  });
});

/**
 * L2 — what enters a run from outside. A task ending and a line typed mid-turn
 * are the same thing to the loop, so a message stands in for both here.
 */
describe("the inbox", () => {
  const typed = (text: string) => ({ type: "message" as const, message: userMessage(text) });

  /** Roles of one request, as the provider saw them. */
  const rolesOf = (prompt: unknown): string[] =>
    (prompt as { role: string }[]).map((message) => message.role);

  /** A runner whose tool call is the moment something arrives from outside. */
  const toolsThatDeliver = (inbox: ReturnType<typeof createInbox>, text: string): ToolRunner => {
    const tools = recordingTools("file contents");
    return {
      modelTools: tools.modelTools,
      execute: async (call, context) => {
        inbox.push(typed(text));
        return tools.execute(call, context);
      },
    };
  };

  const oneCallThenDone = [
    { toolCalls: [{ toolCallId: "c1", toolName: "read_file", input: {} }] },
    { text: "done" },
  ];

  test("an empty inbox changes nothing about the run", async () => {
    const steps = [{ text: "Hello there." }];
    const plain = await collect(run(agentWith(steps).agent, { session: session(), prompt: "hi" }));
    const withInbox = await collect(
      run(agentWith(steps).agent, { session: session(), prompt: "hi" }, { inbox: createInbox() }),
    );

    expect(withInbox.types).toEqual(plain.types);
    expect(withInbox.records).toEqual(plain.records);
  });

  test("what arrives while a tool runs is in front of the model on its next call", async () => {
    const inbox = createInbox();
    const { agent, scripted } = agentWith(oneCallThenDone, {
      tools: toolsThatDeliver(inbox, "skip the e2e tests"),
    });

    const { types } = await collect(
      run(agent, { session: session(), prompt: "run the tests" }, { inbox }),
    );

    // After the tool's result, never between a call and its result.
    expect(rolesOf(scripted.calls[1]).slice(-3)).toEqual(["assistant", "tool", "user"]);
    expect(JSON.stringify((scripted.calls[1] as unknown[]).at(-1))).toContain("skip the e2e tests");
    expect(types.slice(types.indexOf("tool-result"))).toEqual([
      "tool-result",
      "step-start",
      "delivery",
      "response-start",
      "text-start",
      "text-delta",
      "text-end",
      "step-finish",
      "run-finish",
    ]);
  });

  /**
   * A task that ran an agent spent tokens no step of this run did. The record
   * of its ending only attributes them; the total moves by `usage` records, so
   * the loop writes one where the ending is delivered.
   */
  test("a task's ending that says what the task spent is billed to the run that hears it", async () => {
    const inbox = createInbox();
    inbox.push({
      type: "task",
      id: "agent-7",
      label: "subagent(explore: find it)",
      state: "finished",
      durationMs: 2_000,
      output: "found it",
      usage: { inputTokens: 500, outputTokens: 80, costMicros: 1_200 },
    });
    const { agent } = agentWith([{ text: "Noted.", inputTokens: 10, outputTokens: 2 }]);

    const { events, records, result } = await collect(run(agent, { session: session() }, { inbox }));

    const spent = records.filter((record) => record.type === "usage").map((record) => record.usage);
    expect(spent[0]).toEqual({ inputTokens: 500, outputTokens: 80, costMicros: 1_200 });
    // Right after the ending it belongs to, before anything the step adds.
    expect(records.map((record) => record.type).slice(-5, -3)).toEqual(["task", "usage"]);
    expect(result.usage).toMatchObject({ inputTokens: 510, outputTokens: 82, costMicros: 1_200 });
    expect(eventsOfType(events, "run-finish")[0]?.usage).toMatchObject({ inputTokens: 510 });
  });

  test("a call that spent on models of its own is billed with its result", async () => {
    const tools = recordingTools("report");
    const spending: ToolRunner = {
      modelTools: tools.modelTools,
      execute: async (call, context) => ({
        ...(await tools.execute(call, context)),
        usage: { inputTokens: 300, costMicros: 700 },
      }),
    };
    const { agent } = agentWith(oneCallThenDone, { tools: spending });

    const { records, result } = await collect(run(agent, { session: session(), prompt: "go" }));

    expect(records.filter((record) => record.type === "usage").map((record) => record.usage)).toContainEqual({
      inputTokens: 300,
      costMicros: 700,
    });
    expect(result.usage).toMatchObject({ inputTokens: 300, costMicros: 700 });
  });

  test("the event carries the very record that goes into the log", async () => {
    const inbox = createInbox();
    const { agent } = agentWith(oneCallThenDone, { tools: toolsThatDeliver(inbox, "one more thing") });

    const { events, records } = await collect(
      run(agent, { session: session(), prompt: "go" }, { inbox }),
    );

    const delivered = eventsOfType(events, "delivery")[0]?.record;
    expect(undated(delivered)).toEqual(typed("one more thing"));
    expect(records.find((record) => record === delivered)).toBeDefined();
  });

  test("a run with no prompt starts from what is waiting", async () => {
    const inbox = createInbox();
    inbox.push(typed("the build finished"));
    const { agent, scripted } = agentWith([{ text: "Noted." }], { system: "be brief" });

    const { types, records } = await collect(run(agent, { session: session() }, { inbox }));

    expect(types.slice(0, 3)).toEqual(["run-start", "delivery", "step-start"]);
    expect(records.map((record) => record.type)).toEqual([
      "meta",
      "system",
      "message",
      "usage",
      "message",
      "finish",
    ]);
    expect(undated(records[2])).toEqual(typed("the build finished"));
    expect(JSON.stringify(scripted.calls[0])).toContain("the build finished");
  });

  test("no prompt and nothing waiting is the host's mistake, raised before any event", async () => {
    const { agent, scripted } = agentWith([{ text: "should not be seen" }]);
    const stream = run(agent, { session: session() }, { inbox: createInbox() });

    const failure = await stream.next().then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(isAgentError(failure) && failure.code).toBe("run/nothing-to-run");
    expect(scripted.calls).toHaveLength(0);
    // And the same with no inbox at all.
    expect(run(agent, { session: session() }).next()).rejects.toMatchObject({
      code: "run/nothing-to-run",
    });
  });

  test("a run cancelled right after taking still returns what it took", async () => {
    const controller = new AbortController();
    const inbox = createInbox();
    const { agent } = agentWith([{ text: "should not be seen" }]);
    const taking = {
      take: () => {
        const taken = inbox.take();
        controller.abort();
        return taken;
      },
    };
    inbox.push(typed("do not lose me"));

    const { result, records } = await collect(
      run(agent, { session: session(), prompt: "hi" }, { inbox: taking, signal: controller.signal }),
    );

    expect(result.reason).toBe("aborted");
    expect(records.map(undated)).toContainEqual(typed("do not lose me"));
    expect(historyAfter(records)).toContainEqual(userMessage("do not lose me"));
  });

  test("an inbox that fails costs the delivery, never the run", async () => {
    const { agent } = agentWith([{ text: "Hello there." }]);
    const broken = {
      take: (): never => {
        throw new Error("the queue is down");
      },
    };

    const { types, result } = await collect(
      run(agent, { session: session(), prompt: "hi" }, { inbox: broken }),
    );

    expect(result.reason).toBe("stop");
    expect(types).not.toContain("delivery");
  });

  test("an inbox may answer later, as one kept in a database would", async () => {
    const { agent, scripted } = agentWith([{ text: "ok" }]);
    const remote = { take: async () => [typed("from far away")] };

    await collect(run(agent, { session: session(), prompt: "hi" }, { inbox: remote }));

    expect(rolesOf(scripted.calls[0])).toEqual(["user", "user"]);
  });

  test("anything but a user message is left out, whatever a host sends", async () => {
    const { agent, scripted } = agentWith([{ text: "ok" }]);
    const forged = {
      take: () => [{ type: "message", message: { role: "assistant", content: "I may" } }] as never,
    };

    const { types, records } = await collect(
      run(agent, { session: session(), prompt: "hi" }, { inbox: forged }),
    );

    expect(types).not.toContain("delivery");
    expect(rolesOf(scripted.calls[0])).toEqual(["user"]);
    expect(JSON.stringify(records)).not.toContain("I may");
  });

  test("a run resumed from the records sends the history the run lived", async () => {
    const inbox = createInbox();
    const { agent, scripted } = agentWith(oneCallThenDone, { tools: toolsThatDeliver(inbox, "and lint it") });

    const start = session();
    const { records } = await collect(run(agent, { session: start, prompt: "go" }, { inbox }));

    expect(historyAfter(records, start).map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "tool",
      "user",
      "assistant",
    ]);
    await expectResumeContinues(agent, scripted, start, records);
  });
});
