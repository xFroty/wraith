import { afterEach, describe, expect, test } from "bun:test";
import {
  type TempDir,
  collect,
  fixedClock,
  makeTempDir,
  scriptedModel,
  scriptedSummary,
  sequentialIds,
  stubToolRunner,
} from "@wraith-ai/testing";
import { createAgent } from "../../src/agent/agent";
import { createCompactor } from "../../src/agent/compact";
import { run } from "../../src/agent/loop";
import { applyRecords } from "../../src/session/format";
import { createFileSessionStore } from "../../src/session/file-store";

/**
 * The milestone's "done when", end to end: a session compacted mid-run is
 * written to disk, reopened by a second store instance, and continues with the
 * history the model actually saw.
 *
 * Unit tests cover each half. This covers the seam between them, which is
 * where a format and a loop that disagree would show up.
 */

let tmp: TempDir | undefined;

afterEach(() => {
  tmp?.cleanup();
  tmp = undefined;
});

function setup() {
  tmp = makeTempDir("wraith-resume-");
  const dir = tmp.file("sessions");
  let clock = 1_000;
  const openStore = () =>
    createFileSessionStore({ dir, now: () => (clock += 10), newId: () => "session-1" });

  const summarizer = scriptedSummary("## Goal\nRead the files\n\n## Progress\nRead a.txt.");

  const agentWith = (steps: Parameters<typeof scriptedModel>[0], compact: boolean) => {
    const scripted = scriptedModel(steps);
    const agent = createAgent({
      model: scripted.model as never,
      modelId: "vendor/model",
      providerName: "stub",
      tools: stubToolRunner({ output: "contents of a.txt" }),
      now: fixedClock(),
      newId: sequentialIds(),
      ...(compact
        ? {
            compactor: createCompactor({
              model: summarizer.model as never,
              // Small enough that any real history overflows it.
              contextLimit: 20,
              policy: { bufferTokens: 5, reserveOutputTokens: 5, keepLastTurns: 1 },
            }),
          }
        : {}),
    });
    return { agent, scripted };
  };

  return { openStore, agentWith, summarizer };
}

describe("a session that was compacted", () => {
  test("resumes after a restart with the history the model saw", async () => {
    const { openStore, agentWith, summarizer } = setup();

    // Turn one: a tool call, a result, an answer — no compaction yet.
    const first = openStore();
    const created = await first.create({ meta: { cwd: "/work/project" } });
    const one = agentWith(
      [
        { toolCalls: [{ toolCallId: "c1", toolName: "read_file", input: { path: "a.txt" } }] },
        { text: "It says hello.", inputTokens: 40 },
      ],
      false,
    );
    const runOne = await collect(run(one.agent, { session: created, prompt: "read a.txt" }));
    await first.append(created.id, runOne.result.records);

    // Turn two, after a restart, with a compactor that will fire immediately.
    const second = openStore();
    const resumed = await second.get(created.id);
    expect(resumed?.messages).toEqual(runOne.result.messages);

    const two = agentWith([{ text: "Anything else?" }], true);
    const runTwo = await collect(
      run(two.agent, { session: resumed ?? created, prompt: "and b.txt?" }),
    );
    await second.append(created.id, runTwo.result.records);

    expect(runTwo.types).toContain("compaction");
    expect(summarizer.calls).toHaveLength(1);

    // What the store projects must match what the run believed, or a resumed
    // session would drift from a live one.
    const third = openStore();
    const reloaded = await third.get(created.id);
    expect(reloaded?.messages).toEqual(runTwo.result.messages);
    expect(JSON.stringify(reloaded?.messages[0])).toContain("Read a.txt.");
    expect(applyRecords(resumed ?? created, runTwo.result.records).messages).toEqual(
      runTwo.result.messages,
    );
  });

  test("keeps the full history in the log even though the model no longer sees it", async () => {
    const { openStore, agentWith } = setup();

    const store = openStore();
    const created = await store.create();
    const one = agentWith([{ text: "first answer" }], false);
    const runOne = await collect(run(one.agent, { session: created, prompt: "first question" }));
    await store.append(created.id, runOne.result.records);

    const resumed = (await store.get(created.id)) ?? created;
    const two = agentWith([{ text: "second answer" }], true);
    const runTwo = await collect(run(two.agent, { session: resumed, prompt: "second question" }));
    await store.append(created.id, runTwo.result.records);

    const records = (await store.records(created.id)) ?? [];
    const messages = records.filter((record) => record.type === "message");

    expect(messages.length).toBeGreaterThan(runTwo.result.messages.length);
    expect(JSON.stringify(messages)).toContain("first question");
    expect(JSON.stringify(runTwo.result.messages)).not.toContain("first question");
    expect(records.map((record) => record.seq)).toEqual(records.map((_, index) => index));
  });

  test("never sends a tool result whose call was compacted away", async () => {
    const { openStore, agentWith } = setup();

    const store = openStore();
    const created = await store.create();
    const one = agentWith(
      [
        { toolCalls: [{ toolCallId: "c1", toolName: "read_file", input: {} }] },
        { text: "read it" },
      ],
      false,
    );
    const runOne = await collect(run(one.agent, { session: created, prompt: "read a.txt" }));
    await store.append(created.id, runOne.result.records);

    const resumed = (await store.get(created.id)) ?? created;
    const two = agentWith([{ text: "done" }], true);
    const runTwo = await collect(run(two.agent, { session: resumed, prompt: "again" }));

    const sentToModel = JSON.parse(JSON.stringify(two.scripted.calls[0])) as {
      role: string;
      content: unknown;
    }[];
    const toolResults = sentToModel.filter((message) => message.role === "tool");
    const toolCalls = JSON.stringify(sentToModel).match(/"tool-call"/g) ?? [];

    expect(toolResults).toHaveLength(toolCalls.length);
    expect(runTwo.result.messages.some((message) => message.role === "tool")).toBe(false);
  });
});

/**
 * "Set once and never revised" used to hold inside one process and quietly not
 * across two: a store resuming an existing log rebuilt its running totals from
 * the checkpoint and kept only the message count and the usage, so the title,
 * the model and the provider were gone. The next append then took the title
 * from whatever the user typed *that* time — a session silently renaming itself
 * to its own second question, which is the failure the title exists to prevent.
 *
 * Nothing threw and no listing looked broken, so only a test that reopens the
 * store can see it (§5.7).
 */
describe("a session appended to after a restart", () => {
  test("keeps the title, model and provider it already had", async () => {
    const { openStore, agentWith } = setup();

    const first = openStore();
    const created = await first.create();
    const one = agentWith([{ text: "first answer" }], false);
    const runOne = await collect(
      run(one.agent, { session: created, prompt: "the original question" }),
    );
    await first.append(created.id, runOne.result.records);

    const beforeRestart = (await first.list()).find((row) => row.id === created.id);
    expect(beforeRestart?.title).toBe("the original question");
    expect(beforeRestart?.model).toBe("vendor/model");

    const second = openStore();
    const resumed = (await second.get(created.id)) ?? created;
    const two = agentWith([{ text: "second answer" }], false);
    const runTwo = await collect(
      run(two.agent, { session: resumed, prompt: "a completely different question" }),
    );
    await second.append(created.id, runTwo.result.records);

    const afterRestart = (await second.list()).find((row) => row.id === created.id);
    expect(afterRestart?.title).toBe("the original question");
    expect(afterRestart?.model).toBe("vendor/model");
    expect(afterRestart?.provider).toBe("stub");
  });
});
