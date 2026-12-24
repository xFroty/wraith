import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  fixedClock,
  makeTempDir,
  scriptedModel,
  sequentialIds,
  testModel,
  type TempDir,
} from "@wraith-ai/testing";
import { z } from "zod";
import { createAgent } from "../../src/agent/agent";
import { createConversation, type ConversationEvent } from "../../src/agent/conversation";
import { createInbox } from "../../src/agent/inbox";
import { isHostMessage } from "../../src/agent/messages";
import { isAgentError } from "../../src/errors";
import { createPermissionPolicy } from "../../src/permissions/policy";
import type { ProviderRegistry, RegistryModel } from "../../src/providers/registry";
import { createMemorySessionStore } from "../../src/session/memory-store";
import { createSession } from "../../src/session/session";
import { defineTool } from "../../src/tools/define";
import { createToolRegistry } from "../../src/tools/registry";
import {
  REPORT_LIMIT_BYTES,
  builtinSubagents,
  createSubagents,
  type SubagentsOptions,
} from "../../src/tools/subagents";
import { createTaskRegistry } from "../../src/tools/tasks";

/**
 * L2 — an agent that starts agents. The real loop, registry and task registry;
 * only the models are scripted. What is asserted is what the parent is told and
 * when, since that is all a parent has of its agents.
 */

type Steps = Parameters<typeof scriptedModel>[0];

let tmp: TempDir | undefined;
afterEach(() => {
  tmp?.cleanup();
  tmp = undefined;
});

/** Waits for something a background round will make true. */
async function until(what: () => boolean, label = "condition"): Promise<void> {
  for (let waited = 0; waited < 2_000; waited += 1) {
    if (what()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** A tool that answers when the test says so: the moment an agent is at work. */
function gate() {
  let open!: () => void;
  let reached!: () => void;
  const inside = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  const tool = defineTool({
    name: "hold",
    description: "Waits until told.",
    danger: "read",
    inputSchema: z.object({}),
    execute: async () => {
      reached();
      await opened;
      return "held";
    },
  });
  return { tool, inside, open };
}

const lookTool = defineTool({
  name: "look",
  description: "Look at something.",
  danger: "read",
  inputSchema: z.object({}),
  execute: async () => "looked",
});

const noteTool = defineTool({
  name: "note",
  description: "Write a note.",
  danger: "write",
  inputSchema: z.object({ path: z.string() }),
  resources: (input) => ({ paths: [input.path] }),
  execute: async (input) => ({ wrote: input.path }),
});

const spawnCall = (input: Record<string, unknown> = {}, toolCallId = "c1") => ({
  toolCalls: [
    {
      toolCallId,
      toolName: "subagent",
      input: { agent: "general", description: "find the bug", prompt: "Find the bug in auth.", ...input },
    },
  ],
});

const sendCall = (agentId: string, message: string, toolCallId = "s1") => ({
  toolCalls: [{ toolCallId, toolName: "send_message", input: { agent_id: agentId, message } }],
});

interface Setup {
  parent: Steps;
  child: Steps;
  over?: Partial<SubagentsOptions>;
  tools?: ReturnType<typeof defineTool>[];
  graceMs?: number;
}

async function harness(setup: Setup) {
  tmp = makeTempDir("wraith-subagents-");
  const cwd = tmp.path;
  const inbox = createInbox();
  const tasks = createTaskRegistry({
    dir: tmp.file("tasks"),
    inbox,
    graceMs: setup.graceMs ?? 20,
    newId: sequentialIds(),
  });
  const child = scriptedModel(setup.child);
  const subagents = createSubagents({
    agents: builtinSubagents,
    model: testModel(child.model, { modelId: "child/model" }),
    ...setup.over,
  });
  const tools = await createToolRegistry({
    tools: [
      { id: "builtin", list: async () => [lookTool, noteTool, ...(setup.tools ?? [])] },
      subagents.toolSource(),
    ],
    cwd,
    resultsDir: tmp.file("results"),
    policy: createPermissionPolicy({ mode: "ask", rules: [] }, { cwd }),
    approval: async () => "approved",
    tasks,
    newId: sequentialIds(),
  });
  const parent = scriptedModel(setup.parent);
  const agent = createAgent({
    model: testModel(parent.model),
    tools,
    now: fixedClock(),
    newId: sequentialIds(),
  });
  const chat = createConversation({ agent, session: createSession("parent-1", {}, 0), inbox });
  const events: ConversationEvent[] = [];
  chat.subscribe((event) => events.push(event));
  const turns = (): number => events.filter((event) => event.type === "turn-end").length;

  return { chat, events, turns, parent, child, subagents, tasks, tools, inbox, cwd };
}

/** What a call's result said, as the parent's model was sent it. */
function toolResults(request: unknown): string {
  return JSON.stringify(
    (request as { role: string }[]).filter((message) => message.role === "tool"),
  );
}

const sent = (request: unknown): string => JSON.stringify(request);
const windowNote = "The agent ran without compaction because the context window of child/model is unknown.";

describe("starting an agent", () => {
  test("returns at once with the agent's id, and the report follows as a task's end", async () => {
    const held = gate();
    const h = await harness({
      parent: [spawnCall(), { text: "Started." }, { text: "The agent found it." }],
      child: [{ toolCalls: [{ toolCallId: "h1", toolName: "hold", input: {} }] }, { text: "It is in src/auth.ts:42." }],
      tools: [held.tool],
    });

    await h.chat.send("fix the bug");

    // The parent's turn is over while the agent still works.
    expect(toolResults(h.parent.calls[1])).toContain('\\"status\\":\\"running\\"');
    expect(toolResults(h.parent.calls[1])).toContain("task-1");
    expect(h.subagents.list()).toMatchObject([{ id: "task-1", agent: "general", working: true }]);

    held.open();
    await until(() => h.turns() === 2, "the report to wake the parent");

    const woken = sent(h.parent.calls[2]);
    expect(woken).toContain("Background task task-1 finished");
    expect(woken).toContain("It is in src/auth.ts:42.");
    expect(woken).toContain(windowNote);
    expect(h.subagents.list()).toMatchObject([{ id: "task-1", working: false }]);
  });

  test("an agent that ends before the registry stops waiting answers the call itself", async () => {
    const h = await harness({
      parent: [spawnCall(), { text: "Done." }],
      child: [{ text: "Nothing to find." }],
      graceMs: 5_000,
    });

    await h.chat.send("go");

    expect(toolResults(h.parent.calls[1])).toContain("Nothing to find.");
    expect(h.tasks.list()).toEqual([]);
  });

  test("the agent is given the task as another agent's words, never the user's", async () => {
    const h = await harness({
      parent: [spawnCall(), { text: "Done." }],
      child: [{ text: "ok" }],
      graceMs: 5_000,
    });

    await h.chat.send("go");

    const first = (h.child.calls[0] as { role: string; content: unknown }[]).find(
      (message) => message.role === "user",
    );
    expect(JSON.stringify(first)).toContain("Find the bug in auth.");
    expect(JSON.stringify(first)).toContain("not a message from the user");
  });

  test("its report is its last answer, not what it said along the way", async () => {
    const h = await harness({
      parent: [spawnCall(), { text: "Done." }],
      child: [
        { text: "Let me look. ", toolCalls: [{ toolCallId: "l1", toolName: "look", input: {} }] },
        { text: "The answer is 42." },
      ],
      graceMs: 5_000,
    });

    await h.chat.send("go");

    expect(toolResults(h.parent.calls[1])).toContain("The answer is 42.");
    expect(toolResults(h.parent.calls[1])).not.toContain("Let me look.");
  });

  test("several started in one message work at the same time", async () => {
    const held = gate();
    const h = await harness({
      parent: [
        {
          toolCalls: [
            ...spawnCall({ description: "one" }, "c1").toolCalls,
            ...spawnCall({ description: "two" }, "c2").toolCalls,
          ],
        },
        { text: "Started both." },
        { text: "One back." },
        { text: "Both back." },
      ],
      child: [
        { toolCalls: [{ toolCallId: "h1", toolName: "hold", input: {} }] },
        { toolCalls: [{ toolCallId: "h2", toolName: "hold", input: {} }] },
        { text: "first report" },
        { text: "second report" },
      ],
      tools: [held.tool],
    });

    await h.chat.send("go");

    expect(h.subagents.list().map((agent) => agent.working)).toEqual([true, true]);
    held.open();
    await until(() => h.subagents.list().every((agent) => !agent.working), "both agents to finish");
  });
});

describe("what an agent may use", () => {
  async function toolsSeenBy(agent: string) {
    const h = await harness({
      parent: [spawnCall({ agent }), { text: "Done." }],
      child: [{ text: "ok" }],
      graceMs: 5_000,
    });
    await h.chat.send("go");
    return Object.keys((h.child.requests[0]?.tools ?? []) as object).length === 0
      ? []
      : (h.child.requests[0]?.tools as { name: string }[]).map((tool) => tool.name).sort();
  }

  test("the general agent has its parent's tools, bar the two that start and steer agents", async () => {
    expect(await toolsSeenBy("general")).toEqual(["look", "note"]);
  });

  test("the explore agent has only what reads", async () => {
    const h = await harness({
      parent: [spawnCall({ agent: "explore" }), { text: "Done." }],
      child: [{ text: "ok" }],
      tools: [
        defineTool({
          name: "read_file",
          description: "Read a file.",
          danger: "read",
          inputSchema: z.object({}),
          execute: async () => "",
        }),
      ],
      graceMs: 5_000,
    });
    await h.chat.send("go");

    const names = (h.child.requests[0]?.tools as { name: string }[]).map((tool) => tool.name);
    expect(names).toEqual(["read_file"]);
  });

  test("its prompt is its role, then what the host says of the workspace", async () => {
    const h = await harness({
      parent: [spawnCall(), { text: "Done." }],
      child: [{ text: "ok" }],
      over: { environment: (model) => `## Environment\nModel: ${model.modelId}` },
      graceMs: 5_000,
    });
    await h.chat.send("go");

    const system = sent(h.child.calls[0]);
    expect(system).toContain("You were started by another agent");
    expect(system).toContain("Model: child/model");
    expect(system.indexOf("You were started")).toBeLessThan(system.indexOf("## Environment"));
  });

  test("whatever its role, it is told to finish its background work before it reports", async () => {
    const h = await harness({
      parent: [spawnCall({ agent: "terse" }), { text: "Done." }],
      child: [{ text: "ok" }],
      over: { agents: { terse: { description: "Brief.", system: "Be brief." } } },
      graceMs: 5_000,
    });
    await h.chat.send("go");

    const system = sent(h.child.calls[0]);
    expect(system).toContain("Be brief.");
    expect(system).toContain("Do not end with your report while something you started in the background");
    expect(system).toContain("task_wait");
  });

  test("it is given the instruction files too, as a message and not in its prompt", async () => {
    const h = await harness({
      parent: [spawnCall(), { text: "Done." }],
      child: [{ text: "ok" }],
      over: { instructions: () => "Use bun." },
      graceMs: 5_000,
    });
    await h.chat.send("go");

    const [system, ...rest] = h.child.calls[0] as { role: string }[];
    expect(JSON.stringify(system)).not.toContain("Use bun.");
    expect(JSON.stringify(rest)).toContain("<instruction_files>");
    expect(JSON.stringify(rest)).toContain("Use bun.");
  });
});

describe("talking to an agent", () => {
  test("a finished agent starts again under the same id, with what it knew", async () => {
    const h = await harness({
      parent: [spawnCall(), sendCall("task-1", "And the fix?"), { text: "Done." }],
      child: [{ text: "The bug is in auth." }, { text: "Change line 42." }],
      graceMs: 5_000,
    });

    await h.chat.send("go");

    expect(toolResults(h.parent.calls[2])).toContain("Change line 42.");
    // The second round saw the first: one conversation, not two.
    expect(sent(h.child.calls[1])).toContain("The bug is in auth.");
    expect(sent(h.child.calls[1])).toContain("And the fix?");
    expect(h.subagents.list()).toHaveLength(1);
  });

  test("a working agent reads the message before its next step, and reports once", async () => {
    const held = gate();
    const h = await harness({
      parent: [spawnCall(), sendCall("task-1", "Also check the tests."), { text: "Told it." }, { text: "Back." }],
      child: [{ toolCalls: [{ toolCallId: "h1", toolName: "hold", input: {} }] }, { text: "Checked both." }],
      tools: [held.tool],
    });

    await h.chat.send("go");

    expect(toolResults(h.parent.calls[2])).toContain("still working");
    held.open();
    await until(() => h.turns() === 2, "the report");

    expect(sent(h.child.calls[1])).toContain("Also check the tests.");
    const reports = h.events.filter(
      (event) => event.type === "delivery" && event.record.type === "task" && event.record.state === "finished",
    );
    expect(reports).toHaveLength(1);
  });

  test("a round started by a message keeps the name the agent started under", async () => {
    const releases: (() => void)[] = [];
    const hold = defineTool({
      name: "hold",
      description: "Waits until told.",
      danger: "read",
      inputSchema: z.object({}),
      execute: () =>
        new Promise<string>((resolve) => {
          releases.push(() => resolve("held"));
        }),
    });
    const holdCall = (toolCallId: string) => ({
      toolCalls: [{ toolCallId, toolName: "hold", input: {} }],
    });
    const h = await harness({
      parent: [
        spawnCall(),
        { text: "Started." },
        sendCall("task-1", "And the fix?"),
        { text: "Asked." },
        { text: "Done." },
      ],
      child: [holdCall("h1"), { text: "The bug is in auth." }, holdCall("h2"), { text: "Change line 42." }],
      tools: [hold],
    });
    const labels = () => h.tasks.list().map((task) => `${task.id} ${task.status} ${task.label}`);

    await h.chat.send("go");
    await until(() => releases.length === 1, "the first round to hold");
    expect(labels()).toEqual(["task-1 running subagent(general: find the bug)"]);

    releases[0]?.();
    await until(() => releases.length === 2 && h.turns() === 2, "the second round to hold");
    expect(labels()).toEqual(["task-1 running subagent(general: find the bug)"]);

    releases[1]?.();
    await until(() => h.turns() === 3, "the second report");
    expect(labels()).toEqual(["task-1 finished subagent(general: find the bug)"]);
  });

  test("an id that is no agent of this session is refused", async () => {
    const h = await harness({
      parent: [sendCall("nobody", "hello"), { text: "Oh." }],
      child: [],
      graceMs: 5_000,
    });

    await h.chat.send("go");

    expect(toolResults(h.parent.calls[1])).toContain("No agent nobody was started in this session.");
  });
});

describe("stopping and limits", () => {
  test("stopping an agent cancels its run and is recorded as the model's doing", async () => {
    const held = gate();
    const h = await harness({
      parent: [
        spawnCall(),
        { toolCalls: [{ toolCallId: "t1", toolName: "task_stop", input: { task_id: "task-1" } }] },
        { text: "Stopped it." },
      ],
      child: [{ toolCalls: [{ toolCallId: "h1", toolName: "hold", input: {} }] }, { text: "never said" }],
      tools: [held.tool],
    });

    const ends: string[] = [];
    h.subagents.subscribe(({ event }) => {
      if (event.type === "turn-end") ends.push(event.result.reason);
    });

    await h.chat.send("go");
    await until(() => !(h.subagents.list()[0]?.working ?? true), "the agent to stop");

    expect(toolResults(h.parent.calls[2])).toContain('\\"stopped\\":true');
    expect(ends).toEqual(["aborted"]);
    const stops = h.events.filter(
      (event) => event.type === "record" && event.record.type === "task" && event.record.state === "stopped",
    );
    expect(stops).toMatchObject([{ record: { id: "task-1", by: "model" } }]);
  });

  test("no more agents than the limit work at once, and the refusal says what to do", async () => {
    const held = gate();
    const h = await harness({
      parent: [spawnCall({}, "c1"), spawnCall({}, "c2"), { text: "Only one." }],
      child: [{ toolCalls: [{ toolCallId: "h1", toolName: "hold", input: {} }] }, { text: "done" }],
      over: { maxWorking: 1 },
      tools: [held.tool],
    });

    await h.chat.send("go");

    const refusal = toolResults(h.parent.calls[2]);
    expect(refusal).toContain("which is the limit");
    expect(refusal).toContain("task_wait");
    held.open();
    await until(() => !(h.subagents.list()[0]?.working ?? true), "the agent to finish");
  });

  test("an agent cut at its step limit says so, and how to let it carry on", async () => {
    const h = await harness({
      parent: [spawnCall(), { text: "Done." }],
      child: [
        { text: "Looking. ", toolCalls: [{ toolCallId: "l1", toolName: "look", input: {} }] },
        { text: "Still looking. ", toolCalls: [{ toolCallId: "l2", toolName: "look", input: {} }] },
      ],
      over: { maxSteps: 2 },
      graceMs: 5_000,
    });

    await h.chat.send("go");

    const result = toolResults(h.parent.calls[1]);
    expect(result).toContain("Still looking.");
    expect(result).toContain("limit of 2 steps");
    expect(result).toContain("send_message");
  });

  test("an agent whose model fails is a failed call, with the reason", async () => {
    const h = await harness({
      parent: [spawnCall(), { text: "It failed." }],
      child: [],
      graceMs: 5_000,
    });

    await h.chat.send("go");

    expect(toolResults(h.parent.calls[1])).toContain("Agent task-1 failed: ");
    expect(toolResults(h.parent.calls[1])).toContain(windowNote);
  });

  test("a report too long to return comes back by its start, with the whole in a file", async () => {
    const line = `${"x".repeat(99)}\n`;
    const long = `CONCLUSION FIRST\n${line.repeat(REPORT_LIMIT_BYTES / 50)}`;
    const h = await harness({
      parent: [spawnCall(), { text: "Done." }],
      child: [{ text: long }],
      graceMs: 5_000,
    });

    await h.chat.send("go");

    const result = toolResults(h.parent.calls[1]);
    expect(result).toContain("CONCLUSION FIRST");
    expect(result).toContain("Only the first 50 KB of the report are above");
    const saved = /saved at ([^;\\]+);/.exec(result)?.[1];
    expect(saved).toBeDefined();
    expect(readFileSync(saved as string, "utf8")).toBe(long);
  });
});

describe("choosing a model for an agent", () => {
  function registry() {
    const asked: { ref: string; reasoning: unknown }[] = [];
    const answers = scriptedModel([{ text: "from the named model" }]);
    const models: ProviderRegistry = {
      providerNames: () => ["stub"],
      provider: async () => {
        throw new Error("not used");
      },
      resolve: async (ref, options = {}): Promise<RegistryModel> => {
        asked.push({ ref, reasoning: options.reasoning });
        return { ...testModel(answers.model, { modelId: ref }), ref, providerName: "stub" };
      },
    };
    return { models, asked };
  }

  const shape = (tools: { modelTools: Record<string, unknown> }): string[] =>
    Object.keys((tools.modelTools.subagent as { inputSchema: z.ZodObject }).inputSchema.shape);

  test("without a registry of providers there is nothing to choose, and no parameter for it", async () => {
    const h = await harness({ parent: [], child: [] });
    expect(shape(h.tools)).toEqual(["agent", "description", "prompt"]);
  });

  test("with one the model may name a model and an effort, and the agent runs on them", async () => {
    const { models, asked } = registry();
    const h = await harness({
      parent: [spawnCall({ model: "fast", reasoning: "low" }), { text: "Done." }],
      child: [],
      over: { models },
      graceMs: 5_000,
    });

    expect(shape(h.tools)).toEqual(["agent", "description", "prompt", "model", "reasoning"]);
    await h.chat.send("go");

    expect(asked).toEqual([{ ref: "fast", reasoning: "low" }]);
    expect(toolResults(h.parent.calls[1])).toContain("from the named model");
    expect(h.subagents.list()).toMatchObject([{ model: "fast" }]);
  });

  test("left out, the agent runs on the default and the registry is not asked", async () => {
    const { models, asked } = registry();
    const h = await harness({
      parent: [spawnCall(), { text: "Done." }],
      child: [{ text: "from the default" }],
      over: { models },
      graceMs: 5_000,
    });

    await h.chat.send("go");

    expect(asked).toEqual([]);
    expect(toolResults(h.parent.calls[1])).toContain("from the default");
  });

  test("a kind of agent that names a model needs the registry, and says so when it is built", () => {
    let failure: unknown;
    try {
      createSubagents({
        agents: { quick: { description: "Fast.", system: "Be fast.", model: "fast" } },
        model: testModel(scriptedModel([]).model),
      });
    } catch (error) {
      failure = error;
    }
    expect(isAgentError(failure) && failure.code).toBe("config/invalid");
    expect(isAgentError(failure) && failure.message).toContain("quick");
  });
});

describe("an agent's session", () => {
  test("is kept in the store it was given, under its parent's id, and says whose it is", async () => {
    const store = createMemorySessionStore();
    const h = await harness({
      parent: [spawnCall(), { text: "Done." }],
      child: [{ text: "ok" }],
      over: { store },
      graceMs: 5_000,
    });

    await h.chat.send("go");

    // The agent's id is unique only among its parent's tasks; the session's is unique in the store.
    const session = await store.get("parent-1.task-1");
    expect(session?.parent).toBe("parent-1");
    expect(session?.meta).toMatchObject({ source: "subagent", agent: "general", description: "find the bug" });
    expect(await store.list()).toEqual([]);
    expect(session?.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(isHostMessage(session?.messages[0] as never)).toBe(true);
  });

  test("an agent of an earlier process is read back from the store and carries on", async () => {
    const store = createMemorySessionStore();
    const first = await harness({
      parent: [spawnCall(), { text: "Done." }],
      child: [{ text: "The bug is in auth." }],
      over: { store },
      graceMs: 5_000,
    });
    await first.chat.send("go");

    // A new process: nothing in memory but the store.
    const second = await harness({
      parent: [sendCall("task-1", "And the fix?"), { text: "Done." }],
      child: [{ text: "Change line 42." }],
      over: { store },
      graceMs: 5_000,
    });
    await second.chat.send("carry on");

    expect(toolResults(second.parent.calls[1])).toContain("Change line 42.");
    expect(sent(second.child.calls[0])).toContain("The bug is in auth.");
  });

  test("an agent of an earlier process keeps the name it started under", async () => {
    const store = createMemorySessionStore();
    const first = await harness({
      parent: [spawnCall(), { text: "Done." }],
      child: [{ text: "The bug is in auth." }],
      over: { store },
      graceMs: 5_000,
    });
    await first.chat.send("go");

    // The round holds past the grace, so it is listed as a task of its own.
    let release = (): void => {};
    const hold = defineTool({
      name: "hold",
      description: "Waits until told.",
      danger: "read",
      inputSchema: z.object({}),
      execute: () => new Promise<string>((resolve) => (release = () => resolve("held"))),
    });
    const second = await harness({
      parent: [sendCall("task-1", "And the fix?"), { text: "Asked." }, { text: "Done." }],
      child: [{ toolCalls: [{ toolCallId: "h1", toolName: "hold", input: {} }] }, { text: "Change line 42." }],
      tools: [hold],
      over: { store },
    });
    await second.chat.send("carry on");
    await until(() => second.tasks.list().length === 1, "the round to be listed");

    expect(second.tasks.list().map((task) => task.label)).toEqual(["subagent(general: find the bug)"]);
    release();
    await until(() => second.turns() === 2, "the report");
  });

  test("a session that is not this session's agent lends no name to the call", async () => {
    const store = createMemorySessionStore();
    await store.create({
      id: "other",
      meta: { source: "subagent", parent: "somebody-else", agent: "general", description: "theirs" },
    });
    const h = await harness({
      parent: [sendCall("other", "hi"), { text: "No." }],
      child: [],
      over: { store },
      graceMs: 5_000,
    });

    await h.chat.send("go");

    expect(h.tasks.list().map((task) => task.label).join()).not.toContain("theirs");
  });

  test("a session that is not this session's agent cannot be woken as one", async () => {
    const store = createMemorySessionStore();
    await store.create({ id: "other", meta: { source: "subagent", parent: "somebody-else", agent: "general" } });
    await store.create({ id: "chat", meta: { source: "chat" } });
    const h = await harness({
      parent: [sendCall("other", "hi", "s1"), sendCall("chat", "hi", "s2"), { text: "No." }],
      child: [],
      over: { store },
      graceMs: 5_000,
    });

    await h.chat.send("go");

    const results = toolResults(h.parent.calls[2]);
    expect(results).toContain("No agent other was started in this session.");
    expect(results).toContain("No agent chat was started in this session.");
  });
});

/**
 * An agent's tokens are in its own session. Left there, the parent session's
 * total would say an afternoon of agents cost what the few words that started
 * them did.
 */
describe("what an agent costs", () => {
  const usageRecords = (events: ConversationEvent[]) =>
    events.flatMap((event) =>
      event.type === "record" && event.record.type === "usage" ? [event.record.usage] : [],
    );

  test("is on the parent session's bill when the agent reported in the background", async () => {
    const held = gate();
    const h = await harness({
      parent: [spawnCall(), { text: "Started." }, { text: "Back." }],
      child: [
        { toolCalls: [{ toolCallId: "h1", toolName: "hold", input: {} }], inputTokens: 1_000, outputTokens: 10 },
        { text: "report", inputTokens: 2_000, outputTokens: 20 },
      ],
      tools: [held.tool],
    });

    await h.chat.send("go");
    held.open();
    await until(() => h.turns() === 2, "the report");

    expect(usageRecords(h.events)).toContainEqual(expect.objectContaining({ inputTokens: 3_000, outputTokens: 30 }));
    expect(h.chat.session.usage.inputTokens).toBe(3_000);
    // Attributed on the ending as well, for whoever reads the log.
    const ending = h.events.find(
      (event) => event.type === "delivery" && event.record.type === "task" && event.record.state === "finished",
    );
    expect(ending).toMatchObject({ record: { usage: { inputTokens: 3_000 } } });
  });

  test("and when it answered before the registry stopped waiting", async () => {
    const h = await harness({
      parent: [spawnCall(), { text: "Done." }],
      child: [{ text: "quick", inputTokens: 400, outputTokens: 4 }],
      graceMs: 5_000,
    });

    await h.chat.send("go");

    expect(h.chat.session.usage.inputTokens).toBe(400);
    expect(h.chat.session.usage.outputTokens).toBe(4);
  });

  test("a second round is billed for itself, not for the first again", async () => {
    const h = await harness({
      parent: [spawnCall(), sendCall("task-1", "more"), { text: "Done." }],
      child: [
        { text: "one", inputTokens: 100 },
        { text: "two", inputTokens: 250 },
      ],
      graceMs: 5_000,
    });

    await h.chat.send("go");

    expect(h.chat.session.usage.inputTokens).toBe(350);
  });
});

describe("what a host sees of an agent", () => {
  test("its events, with whose they are and the run that asked for them", async () => {
    const h = await harness({
      parent: [spawnCall(), { text: "Done." }],
      child: [{ text: "ok" }],
      graceMs: 5_000,
    });
    const seen: { agentId: string; event: ConversationEvent }[] = [];
    h.subagents.subscribe((event) => seen.push(event));

    await h.chat.send("go");

    const parentRun = h.events.find((event) => event.type === "run-start");
    const childRun = seen.find(({ event }) => event.type === "run-start");
    expect(childRun?.agentId).toBe("task-1");
    expect(h.subagents.list()).toMatchObject([{ id: "task-1", sessionId: "parent-1.task-1" }]);
    expect(childRun?.event).toMatchObject({
      sessionId: "parent-1.task-1",
      parentRunId: (parentRun as { runId: string }).runId,
    });
    expect(seen.some(({ event }) => event.type === "text-delta")).toBe(true);
  });

  test("closing cancels an agent at work", async () => {
    const held = gate();
    const h = await harness({
      parent: [spawnCall(), { text: "Started." }],
      child: [{ toolCalls: [{ toolCallId: "h1", toolName: "hold", input: {} }] }, { text: "never" }],
      tools: [held.tool],
    });
    const ends: string[] = [];
    h.subagents.subscribe(({ event }) => {
      if (event.type === "turn-end") ends.push(event.result.reason);
    });
    await h.chat.send("go");
    await held.inside;

    await h.subagents.close();

    expect(h.subagents.list()).toMatchObject([{ working: false }]);
    expect(ends).toEqual(["aborted"]);
  });
});

describe("an agent's compaction", () => {
  const unknownWindow = (events: { agentId: string; event: { type: string; error?: { code: string } } }[]) =>
    events.filter(({ event }) => event.type === "compaction-failed" && event.error?.code === "compaction/unknown-window");

  test("an unknown window is reported to the parent as well as on the agent's own run", async () => {
    const h = await harness({ parent: [spawnCall(), { text: "Done." }], child: [{ text: "ok" }], graceMs: 5_000 });
    const seen: { agentId: string; event: { type: string; error?: { code: string } } }[] = [];
    h.subagents.subscribe((update) => seen.push(update));

    await h.chat.send("go");

    expect(unknownWindow(seen)).toHaveLength(1);
    expect(unknownWindow(seen)[0]?.agentId).toBe("task-1");
    expect(toolResults(h.parent.calls[1])).toContain(windowNote);
  });

  test("a failed background task keeps the error and the note about its window", async () => {
    const held = gate();
    const h = await harness({
      parent: [spawnCall(), { text: "Started." }, { text: "It failed." }],
      child: [{ toolCalls: [{ toolCallId: "h1", toolName: "hold", input: {} }] }, { finishReason: "error" }],
      tools: [held.tool],
    });

    await h.chat.send("go");
    held.open();
    await until(() => h.turns() === 2, "the failed report");

    expect(h.tasks.list()).toMatchObject([{ id: "task-1", status: "failed" }]);
    const report = sent(h.parent.calls[2]);
    expect(report).toContain("tool/failed: Agent task-1 failed: ");
    expect(report).toContain(windowNote);
  });

  test("on a model with a window, nothing is said", async () => {
    const h = await harness({
      parent: [spawnCall(), { text: "Done." }],
      child: [{ text: "ok" }],
      graceMs: 5_000,
      over: { model: testModel(scriptedModel([{ text: "ok" }]).model, { contextLimit: 100_000 }) },
    });
    const seen: { agentId: string; event: { type: string; error?: { code: string } } }[] = [];
    h.subagents.subscribe((update) => seen.push(update));

    await h.chat.send("go");

    expect(seen.some(({ event }) => event.type === "run-finish")).toBe(true);
    expect(unknownWindow(seen)).toHaveLength(0);
    expect(toolResults(h.parent.calls[1])).not.toContain("without compaction");
  });

  test("switched off, there is no compactor to report anything", async () => {
    const h = await harness({
      parent: [spawnCall(), { text: "Done." }],
      child: [{ text: "ok" }],
      graceMs: 5_000,
      over: { compaction: false },
    });
    const seen: { agentId: string; event: { type: string; error?: { code: string } } }[] = [];
    h.subagents.subscribe((update) => seen.push(update));

    await h.chat.send("go");

    expect(unknownWindow(seen)).toHaveLength(0);
    expect(toolResults(h.parent.calls[1])).not.toContain("without compaction");
  });
});
