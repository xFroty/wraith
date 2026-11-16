import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fixedClock, pngAttachment, scriptedModel, sequentialIds, stubToolRunner, testModel } from "@wraith-ai/testing";
import { createAgent } from "../../src/agent/agent";
import { createConversation, type ConversationEvent } from "../../src/agent/conversation";
import { createInbox } from "../../src/agent/inbox";
import { hostMessage, userMessage } from "../../src/agent/messages";
import type { ToolRunner } from "../../src/agent/tools";
import * as core from "../../src/index";
import { createMemorySessionStore } from "../../src/session/memory-store";
import type { SessionStore } from "../../src/session/store";

/**
 * L2 — turns on one session. Every case is about order: which run starts when,
 * what each one sees, and what reaches the log.
 */

type Steps = Parameters<typeof scriptedModel>[0];

function agentWith(steps: Steps, tools?: ToolRunner, modelId = "vendor/model") {
  const scripted = scriptedModel(steps);
  const agent = createAgent({
    model: testModel(scripted.model, { modelId }),
    now: fixedClock(),
    newId: sequentialIds(),
    ...(tools === undefined ? {} : { tools }),
  });
  return { agent, scripted };
}

/** A tool that answers when the test says so: the moment a run is in flight. */
function heldTool() {
  let release!: () => void;
  let entered!: () => void;
  const inside = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const stub = stubToolRunner();
  const tools: ToolRunner = {
    modelTools: stub.modelTools,
    execute: async (call, context) => {
      entered();
      await gate;
      return stub.execute(call, context);
    },
  };
  return { tools, inside, release };
}

const callTool = { toolCalls: [{ toolCallId: "c1", toolName: "read_file", input: {} }] };

function record(conversation: { subscribe(listener: (event: ConversationEvent) => void): () => void }) {
  const events: ConversationEvent[] = [];
  conversation.subscribe((event) => events.push(event));
  return events;
}

const promptsOf = (calls: unknown[]): string[][] =>
  calls.map((prompt) =>
    (prompt as { role: string; content: unknown }[])
      .filter((message) => message.role === "user")
      .map((message) => JSON.stringify(message.content)),
  );

describe("turns, one after another", () => {
  test("a second send sees the first exchange", async () => {
    const { agent, scripted } = agentWith([{ text: "one" }, { text: "two" }]);
    const chat = createConversation({ agent });

    await chat.send("first");
    await chat.send("second");

    expect(scripted.calls).toHaveLength(2);
    expect(JSON.stringify(scripted.calls[1])).toContain("one");
    expect(chat.session.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
  });

  test("without a store nothing is written, and the session still grows", async () => {
    const { agent } = agentWith([{ text: "hi" }]);
    const chat = createConversation({ agent });
    await chat.send("hello");
    expect(chat.session.messages).toHaveLength(2);
  });

  test("a conversation working for another run marks every event with that run", async () => {
    const { agent } = agentWith([{ text: "one" }, { text: "two" }]);
    let asker = "run-a";
    const chat = createConversation({ agent, parentRunId: () => asker });
    const events = record(chat);

    await chat.send("first");
    asker = "run-b";
    await chat.send("second");

    const parents = events.flatMap((event) => ("parentRunId" in event ? [event.parentRunId] : []));
    expect(new Set(parents)).toEqual(new Set(["run-a", "run-b"]));
    // Asked at the start of each turn, so a later round belongs to whoever asked for it.
    expect(parents.indexOf("run-b")).toBeGreaterThan(parents.lastIndexOf("run-a"));
  });

  test("and an ordinary one has no parent", async () => {
    const { agent } = agentWith([{ text: "hi" }]);
    const chat = createConversation({ agent });
    const events = record(chat);

    await chat.send("hello");

    expect(events.flatMap((event) => ("parentRunId" in event ? [event.parentRunId] : []))).toContain(null);
    expect(events.some((event) => "parentRunId" in event && event.parentRunId !== null)).toBe(false);
  });

  // Found on a resumed chat: a five-minute turn showed its prompt at the minute it ended.
  test("a prompt is dated when it was sent, not when its turn was written", async () => {
    const scripted = scriptedModel([callTool, { text: "done" }]);
    const agent = createAgent({
      model: testModel(scripted.model),
      now: fixedClock(60_000, 60_000),
      newId: sequentialIds(),
      tools: stubToolRunner(),
    });
    const store = createMemorySessionStore({ now: () => 9_000_000 });
    const session = await store.create();
    const chat = createConversation({ agent, session, store });

    await chat.send("hello");

    const records = (await store.records(session.id)) ?? [];
    const prompt = records.find((entry) => entry.type === "message" && entry.message.role === "user");
    const finish = records.find((entry) => entry.type === "finish");
    expect(prompt?.ts).toBeLessThan(finish?.ts ?? 0);
    expect(finish?.ts).toBeLessThan(9_000_000);
    expect(records.at(-1)).toMatchObject({ type: "checkpoint", ts: 9_000_000 });
  });

  test("with one, the whole run is written before the turn is said to have ended", async () => {
    const { agent } = agentWith([{ text: "hi" }]);
    const store = createMemorySessionStore();
    const session = await store.create();
    const chat = createConversation({ agent, session, store });
    const seen: number[] = [];
    chat.subscribe(async (event) => {
      if (event.type === "turn-end") seen.push(((await store.records(session.id)) ?? []).length);
    });

    await chat.send("hello");

    const records = (await store.records(session.id)) ?? [];
    expect(records.filter((entry) => entry.type === "message")).toHaveLength(2);
    expect(seen[0]).toBe(records.length);
  });

  // A process that dies while the tool runs must not take the call that asked for it.
  test("by the time a tool runs, the call that asked for it is in the log", async () => {
    const held = heldTool();
    const { agent } = agentWith([callTool, { text: "done" }], held.tools);
    const store = createMemorySessionStore();
    const session = await store.create();
    const chat = createConversation({ agent, session, store });

    const running = chat.send("read it");
    await held.inside;
    const logged = (await store.get(session.id))?.messages ?? [];
    held.release();
    await running;

    expect(logged.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(JSON.stringify(logged[1])).toContain('"toolCallId":"c1"');
    expect(chat.session.messages).toEqual((await store.get(session.id))?.messages ?? []);
  });

  test("a write that fails ends the run, and the session keeps only what the log has", async () => {
    let ran = 0;
    const stub = stubToolRunner();
    const tools: ToolRunner = {
      modelTools: stub.modelTools,
      execute: async (call, context) => {
        ran += 1;
        return stub.execute(call, context);
      },
    };
    const { agent } = agentWith([callTool, { text: "done" }], tools);
    const store = createMemorySessionStore();
    const session = await store.create();
    const full: SessionStore = {
      ...store,
      append: async (id, records) => {
        const first = records[0];
        if (first?.type === "message" && first.message.role === "assistant") throw new Error("disk full");
        return store.append(id, records);
      },
    };
    const chat = createConversation({ agent, session, store: full });
    const events = record(chat);

    await chat.send("read it");

    expect(events.find((event) => event.type === "turn-error")).toMatchObject({
      error: { message: "disk full" },
    });
    expect(ran).toBe(0);
    expect(chat.session.messages).toEqual((await store.get(session.id))?.messages ?? []);
  });

  test("a send while busy waits its turn, and clearQueue takes it back", async () => {
    const held = heldTool();
    const { agent, scripted } = agentWith([callTool, { text: "done" }, { text: "later" }], held.tools);
    const chat = createConversation({ agent });

    const running = chat.send("first");
    await held.inside;
    void chat.send("second");
    void chat.send("third");
    expect(chat.queued).toEqual([
      { text: "second", attachments: [] },
      { text: "third", attachments: [] },
    ]);
    chat.clearQueue();
    held.release();
    await running;

    expect(scripted.calls).toHaveLength(2);
  });

  test("turn-start names the prompt, also one that waited in the queue", async () => {
    const held = heldTool();
    const { agent } = agentWith([callTool, { text: "done" }, { text: "later" }], held.tools);
    const chat = createConversation({ agent });
    const events = record(chat);

    const running = chat.send("first");
    await held.inside;
    void chat.send("second");
    held.release();
    await running;

    expect(events.filter((event) => event.type === "turn-start")).toEqual([
      { type: "turn-start", prompt: { text: "first", attachments: [] } },
      { type: "turn-start", prompt: { text: "second", attachments: [] } },
    ]);
  });
});

describe("steering", () => {
  test("a line steered in during the tools reaches the model before its next call", async () => {
    const held = heldTool();
    const { agent, scripted } = agentWith([callTool, { text: "done" }], held.tools);
    const chat = createConversation({ agent });
    const events = record(chat);

    const running = chat.steer("first");
    await held.inside;
    void chat.steer("skip the e2e tests");
    held.release();
    await running;

    expect(scripted.calls).toHaveLength(2);
    const asked = promptsOf(scripted.calls)[1] ?? [];
    expect(asked).toHaveLength(2);
    expect(asked[1]).toContain("skip the e2e tests");
    expect(events.some((event) => event.type === "delivery")).toBe(true);
    expect(events.filter((event) => event.type === "turn-start")).toHaveLength(1);
  });

  test("a line that misses the run starts the next one, without a prompt of its own", async () => {
    const { agent, scripted } = agentWith([{ text: "done" }, { text: "again" }]);
    const chat = createConversation({ agent });
    const events = record(chat);

    // Sent while the only model call is already answering.
    chat.subscribe((event) => {
      if (event.type === "text-delta" && event.text === "done") void chat.steer("one more thing");
    });
    await chat.send("first");

    expect(scripted.calls).toHaveLength(2);
    expect(events.filter((event) => event.type === "turn-start")).toEqual([
      { type: "turn-start", prompt: { text: "first", attachments: [] } },
      { type: "turn-start" },
    ]);
    expect(JSON.stringify(scripted.calls[1])).toContain("one more thing");
  });

  test("steered while idle, it is just a send", async () => {
    const { agent } = agentWith([{ text: "hi" }]);
    const chat = createConversation({ agent });
    const events = record(chat);
    await chat.steer("hello");
    expect(events[0]).toEqual({ type: "turn-start", prompt: { text: "hello", attachments: [] } });
  });

  test("recall takes back what was typed and not taken, and nothing starts after the cancel", async () => {
    const held = heldTool();
    const { agent, scripted } = agentWith([callTool, { text: "never" }], held.tools);
    const chat = createConversation({ agent });
    const events = record(chat);

    const running = chat.send("first");
    await held.inside;
    void chat.steer("skip the e2e tests");
    void chat.send("and then lint");

    expect(chat.recall()).toEqual([
      { text: "skip the e2e tests", attachments: [] },
      { text: "and then lint", attachments: [] },
    ]);
    expect(chat.abort()).toBe(true);
    held.release();
    await running;

    expect(chat.busy).toBe(false);
    expect(events.filter((event) => event.type === "turn-start")).toHaveLength(1);
    expect(JSON.stringify(scripted.calls)).not.toContain("skip the e2e tests");
    expect(JSON.stringify(chat.session.messages)).not.toContain("skip the e2e tests");
  });

  test("without recall, a cancel leaves a steered line to start the next run", async () => {
    const held = heldTool();
    const { agent, scripted } = agentWith([callTool, { text: "next" }], held.tools);
    const chat = createConversation({ agent });

    const running = chat.send("first");
    await held.inside;
    void chat.steer("change of plan");
    chat.abort();
    held.release();
    await running;

    expect(scripted.calls).toHaveLength(2);
    expect(JSON.stringify(scripted.calls[1])).toContain("change of plan");
  });
});

describe("waking", () => {
  const notice = hostMessage("[Background task k3f9qa finished.]");

  test("a record worth a run starts one while idle, with nobody calling wake; one that is not does not", async () => {
    const { agent, scripted } = agentWith([{ text: "noted" }]);
    const inbox = createInbox();
    const chat = createConversation({ agent, inbox });

    inbox.push({ type: "message", message: notice });
    expect(chat.busy).toBe(false);

    inbox.push({ type: "message", message: notice }, { wake: true });
    expect(chat.busy).toBe(true);
    while (chat.busy) await new Promise((resolve) => setTimeout(resolve, 1));

    expect(scripted.calls).toHaveLength(1);
    // Both went in: a run takes everything waiting, not only what rang.
    expect(JSON.stringify(scripted.calls[0]).match(/k3f9qa/g)).toHaveLength(2);
  });

  test("with wake: false a record waits for the host, which may still call wake()", async () => {
    const { agent, scripted } = agentWith([{ text: "noted" }]);
    const inbox = createInbox();
    const chat = createConversation({ agent, inbox, wake: false });

    inbox.push({ type: "message", message: notice }, { wake: true });
    expect(chat.busy).toBe(false);

    chat.wake();
    expect(chat.busy).toBe(true);
    while (chat.busy) await new Promise((resolve) => setTimeout(resolve, 1));
    expect(scripted.calls).toHaveLength(1);
  });

  test("after close() a record starts nothing", async () => {
    const { agent, scripted } = agentWith([{ text: "noted" }]);
    const inbox = createInbox();
    const chat = createConversation({ agent, inbox });
    await chat.close();

    inbox.push({ type: "message", message: notice }, { wake: true });
    expect(chat.busy).toBe(false);
    expect(scripted.calls).toHaveLength(0);
  });

  test("one that arrives after the run's last look, with a ring, gets a run of its own", async () => {
    const { agent, scripted } = agentWith([{ text: "done" }, { text: "noted" }]);
    const inbox = createInbox();
    const chat = createConversation({ agent, inbox });
    chat.subscribe((event) => {
      if (event.type === "run-finish" && scripted.calls.length === 1) {
        inbox.push({ type: "message", message: notice }, { wake: true });
      }
    });

    await chat.send("first");

    expect(scripted.calls).toHaveLength(2);
  });

  test("the same, without a ring, waits for the next turn", async () => {
    const { agent, scripted } = agentWith([{ text: "done" }, { text: "noted" }]);
    const inbox = createInbox();
    const chat = createConversation({ agent, inbox, wake: false });
    chat.subscribe((event) => {
      if (event.type === "run-finish" && scripted.calls.length === 1) {
        inbox.push({ type: "message", message: notice }, { wake: true });
      }
    });

    await chat.send("first");

    expect(scripted.calls).toHaveLength(1);
  });

  test("a record the run took in the middle starts no empty run after it", async () => {
    const held = heldTool();
    const { agent, scripted } = agentWith([callTool, { text: "done" }, { text: "extra" }], held.tools);
    const inbox = createInbox();
    const chat = createConversation({ agent, inbox });

    const running = chat.send("first");
    await held.inside;
    inbox.push({ type: "message", message: notice }, { wake: true });
    held.release();
    await running;

    expect(scripted.calls).toHaveLength(2);
  });

  test("two inboxes: the task's notice never arrives, and nothing says so", async () => {
    const { agent, scripted } = agentWith([{ text: "done" }, { text: "noted" }]);
    const tasksInbox = createInbox();
    // The pitfall, built on purpose: the conversation makes an inbox of its own.
    const chat = createConversation({ agent });

    await chat.send("first");
    tasksInbox.push({ type: "message", message: notice }, { wake: true });
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(scripted.calls).toHaveLength(1);
    expect(tasksInbox.wakes()).toBe(true);
  });
});

describe("around the runs", () => {
  test("use() changes the agent for the next run, and the log names the new model", async () => {
    const first = agentWith([{ text: "one" }]);
    const second = agentWith([{ text: "two" }], undefined, "vendor/other");
    const chat = createConversation({ agent: first.agent });
    const models: string[] = [];
    chat.subscribe((event) => {
      if (event.type !== "record") return;
      const entry = event.record;
      if (entry.type === "meta" && typeof entry.meta.model === "string") models.push(entry.meta.model);
    });

    await chat.send("a");
    chat.use(second.agent);
    await chat.send("b");

    expect(models).toEqual(["vendor/model", "vendor/other"]);
  });

  test("append() moves the session on and writes", async () => {
    const { agent } = agentWith([{ text: "done" }]);
    const store = createMemorySessionStore();
    const session = await store.create();
    const chat = createConversation({ agent, session, store });
    await chat.send("first");

    await chat.append([{ type: "title", title: "Named", source: "user" }]);
    expect((await store.list())[0]?.title).toBe("Named");
  });

  test("during a run, append() writes a title at once and refuses what changes the history", async () => {
    const held = heldTool();
    const { agent } = agentWith([callTool, { text: "done" }], held.tools);
    const store = createMemorySessionStore();
    const session = await store.create();
    const chat = createConversation({ agent, session, store });

    const running = chat.send("first");
    await held.inside;
    const refused = await chat
      .append([{ type: "message", message: hostMessage("slipped in") }])
      .catch((error: unknown) => error);
    expect(core.isAgentError(refused) && refused.code).toBe("conversation/busy");
    await chat.append([
      { type: "title", title: "Named", source: "user" },
      { type: "meta", meta: { note: "kept" } },
    ]);
    expect((await store.list())[0]?.title).toBe("Named");
    held.release();
    await running;

    // The end of the turn starts from the session as it is then, not as it was.
    expect(chat.session.meta.note).toBe("kept");
    expect(JSON.stringify(chat.session.messages)).not.toContain("slipped in");
    expect((await store.get(session.id))?.meta.note).toBe("kept");
  });

  test("without an agent it holds and writes a session, and runs nothing until use()", async () => {
    const store = createMemorySessionStore();
    const session = await store.create();
    const inbox = createInbox();
    const chat = createConversation({ session, store, inbox });
    expect(chat.agent).toBeUndefined();

    const refused = await chat.send("hi").catch((error: unknown) => error);
    expect(core.isAgentError(refused) && refused.code).toBe("conversation/no-agent");
    inbox.push({ type: "message", message: hostMessage("[Background task k3f9qa finished.]") }, { wake: true });
    chat.wake();
    expect(chat.busy).toBe(false);
    await chat.append([{ type: "title", title: "Named", source: "user" }]);
    expect((await store.list())[0]?.title).toBe("Named");

    const { agent, scripted } = agentWith([{ text: "noted" }]);
    chat.use(agent);
    expect(chat.agent).toBe(agent);
    await chat.send("hello");
    // What rang before there was an agent went in with the first send.
    expect(JSON.stringify(scripted.calls[0])).toContain("k3f9qa");
  });

  test("writes go one at a time, in the order they were asked for", async () => {
    const store = createMemorySessionStore();
    const session = await store.create();
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow: SessionStore = {
      ...store,
      append: async (id, records) => {
        const first = records[0];
        const title = first?.type === "title" ? first.title : "?";
        started.push(title);
        if (title === "one") await gate;
        return store.append(id, records);
      },
    };
    const chat = createConversation({ session, store: slow });

    const one = chat.append([{ type: "title", title: "one", source: "user" }]);
    const two = chat.append([{ type: "title", title: "two", source: "user" }]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(started).toEqual(["one"]);

    release();
    await Promise.all([one, two]);
    expect(started).toEqual(["one", "two"]);
    expect((await store.list())[0]?.title).toBe("two");
  });

  test("a failed write is its caller's error, and the next write still goes", async () => {
    const store = createMemorySessionStore();
    const session = await store.create();
    let fail = true;
    const flaky: SessionStore = {
      ...store,
      append: async (id, records) => {
        if (fail) {
          fail = false;
          throw new Error("disk full");
        }
        return store.append(id, records);
      },
    };
    const chat = createConversation({ session, store: flaky });

    const lost = chat.append([{ type: "title", title: "lost", source: "user" }]);
    const kept = chat.append([{ type: "title", title: "kept", source: "user" }]);
    expect(await lost.catch((error: unknown) => (error as Error).message)).toBe("disk full");
    await kept;
    expect((await store.list())[0]?.title).toBe("kept");
  });

  test("abort() ends the run as aborted, keeps its records, and says whether there was one", async () => {
    const held = heldTool();
    const { agent } = agentWith([callTool, { text: "never" }], held.tools);
    const store = createMemorySessionStore();
    const session = await store.create();
    const chat = createConversation({ agent, session, store });
    const events = record(chat);

    expect(chat.abort()).toBe(false);
    const running = chat.send("first");
    await held.inside;
    expect(chat.abort()).toBe(true);
    expect(chat.abort()).toBe(false);
    held.release();
    await running;

    const end = events.find((event) => event.type === "turn-end");
    expect(end?.type === "turn-end" && end.result.reason).toBe("aborted");
    expect(((await store.records(session.id)) ?? []).some((entry) => entry.type === "finish")).toBe(true);
  });

  test("close() writes what is left in the inbox", async () => {
    const { agent } = agentWith([{ text: "hi" }]);
    const store = createMemorySessionStore();
    const session = await store.create();
    const inbox = createInbox();
    const chat = createConversation({ agent, session, store, inbox });
    await chat.send("hello");

    inbox.push({ type: "message", message: hostMessage("stopped when the session ended") });
    await chat.close();

    const messages = (await store.get(session.id))?.messages ?? [];
    expect(JSON.stringify(messages.at(-1))).toContain("stopped when the session ended");
  });

  // No run delivers what is left at close, so nothing else would bill an agent stopped on the way out.
  test("close() bills what a task left in the inbox says it spent", async () => {
    const { agent } = agentWith([{ text: "hi" }]);
    const store = createMemorySessionStore();
    const session = await store.create();
    const inbox = createInbox();
    const chat = createConversation({ agent, session, store, inbox });
    await chat.send("hello");
    const before = (await store.get(session.id))?.usage.inputTokens ?? 0;

    inbox.push({
      type: "task",
      id: "agent-7",
      label: "subagent(general: fix it)",
      state: "stopped",
      durationMs: 9_000,
      by: "host",
      usage: { inputTokens: 700, costMicros: 2_000 },
    });
    await chat.close();

    const after = await store.get(session.id);
    expect((after?.usage.inputTokens ?? 0) - before).toBe(700);
    expect(after?.usage.costMicros).toBe(2_000);
    expect(chat.session.usage.costMicros).toBe(2_000);
  });

  test("a store that fails is a turn-error, and the conversation goes on", async () => {
    const { agent, scripted } = agentWith([{ text: "one" }, { text: "two" }]);
    let fail = true;
    const store = createMemorySessionStore();
    const session = await store.create();
    const flaky: SessionStore = {
      ...store,
      append: async (id, records) => {
        if (fail) {
          fail = false;
          throw new Error("disk full");
        }
        return store.append(id, records);
      },
    };
    const chat = createConversation({ agent, session, store: flaky });
    const events = record(chat);

    await chat.send("first");
    await chat.send("second");

    expect(events.find((event) => event.type === "turn-error")).toMatchObject({
      error: { message: "disk full" },
    });
    // The first write was the first turn's first record, so that turn ended before asking the model.
    expect(scripted.calls).toHaveLength(1);
    expect(JSON.stringify(scripted.calls[0])).toContain("second");
    expect(JSON.stringify(scripted.calls[0])).not.toContain("first");
    expect(chat.session.messages).toEqual((await store.get(session.id))?.messages ?? []);
  });

  test("the history it keeps is the one the log replays", async () => {
    const { agent } = agentWith([{ text: "one" }]);
    const store = createMemorySessionStore();
    const session = await store.create({ messages: [userMessage("earlier")] });
    const chat = createConversation({ agent, session, store });
    await chat.send("now");

    expect((await store.get(session.id))?.messages).toEqual(chat.session.messages);
  });
});

/** The conversation is a convenience, not a privilege: a host can write its own. */
test("uses nothing the core does not export", () => {
  const source = readFileSync(join(import.meta.dir, "../../src/agent/conversation.ts"), "utf8");
  const names = [...source.matchAll(/import\s+(?:type\s+)?\{([^}]+)\}\s+from/g)]
    .flatMap((match) => (match[1] ?? "").split(","))
    .map((name) => name.trim().replace(/^type\s+/, ""))
    .filter((name) => name !== "");
  const exported = readFileSync(join(import.meta.dir, "../../src/index.ts"), "utf8");

  for (const name of names) {
    expect(`${name}: ${new RegExp(`\\b${name}\\b`).test(exported) ? "exported" : "missing"}`).toBe(
      `${name}: exported`,
    );
  }
  expect(names.length).toBeGreaterThan(5);
});

describe("images", () => {
  const image = pngAttachment(640, 480);

  test("a prompt's image reaches the model and the log, in the one form both keep", async () => {
    const { agent, scripted } = agentWith([{ text: "a cat" }]);
    const store = createMemorySessionStore();
    const session = await store.create();
    const chat = createConversation({ agent, session, store });

    await chat.send({ text: "what is this? [Image #1]", attachments: [image] });

    expect(JSON.stringify(scripted.calls[0])).toContain(image.data);
    const stored = (await store.get(session.id))?.messages[0];
    expect(stored).toEqual(userMessage({ text: "what is this? [Image #1]", attachments: [image] }));
  });

  test("an image the vendors would refuse is refused before anything starts", async () => {
    const { agent, scripted } = agentWith([{ text: "never" }]);
    const chat = createConversation({ agent });
    const events = record(chat);

    const sent = chat.send({ text: "look", attachments: [{ data: "AAAA", mediaType: "image/png" }] });

    expect(await sent.then(() => "sent", (error: unknown) => (error as { code?: string }).code)).toBe(
      "attachment/unsupported-type",
    );
    expect(events).toEqual([]);
    expect(scripted.calls).toHaveLength(0);
  });

  test("a tool's image is kept in its result, and moved only in the request of an API that needs it", async () => {
    const scripted = scriptedModel([callTool, { text: "a chart" }]);
    const stub = stubToolRunner();
    const tools: ToolRunner = {
      modelTools: stub.modelTools,
      execute: async (call) => ({ toolCallId: call.toolCallId, toolName: call.toolName, output: "a.png", attachments: [image] }),
    };
    const agent = createAgent({
      model: testModel(scripted.model, { imagesInToolResults: false }),
      now: fixedClock(),
      newId: sequentialIds(),
      tools,
    });
    const store = createMemorySessionStore();
    const session = await store.create();
    await createConversation({ agent, session, store }).send("read a.png");

    const stored = (await store.get(session.id))?.messages ?? [];
    const result = stored.find((message) => message.role === "tool");
    expect(JSON.stringify(result)).toContain(image.data);
    expect(stored.some((message) => JSON.stringify(message).includes("Images from the tool results above"))).toBe(false);

    const second = JSON.stringify(scripted.calls[1]);
    expect(second).toContain("Images from the tool results above:");
    expect(second).toContain(image.data);
  });
});
