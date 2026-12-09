import { afterEach, describe, expect, test } from "bun:test";
import { makeTempDir } from "@wraith-ai/testing";
import { userMessage } from "../../src/agent/messages";
import { isAgentError } from "../../src/errors";
import { createFileSessionStore } from "../../src/session/file-store";
import { createMemorySessionStore } from "../../src/session/memory-store";
import type { SessionStore } from "../../src/session/store";

/**
 * L4 — the storage contract.
 *
 * One suite, every implementation. A store that passes is interchangeable with
 * the others as far as the loop is concerned, which is the whole point of the
 * port; a store that only passes its own tests proves nothing.
 */

interface Harness {
  store: SessionStore;
  /** A second handle on the same data, as a restarted process would see it. */
  reopen(): SessionStore;
  cleanup(): void;
}

function memoryHarness(): Harness {
  let clock = 1_000;
  let counter = 0;
  const store = createMemorySessionStore({
    now: () => (clock += 10),
    newId: () => `session-${++counter}`,
  });
  return { store, reopen: () => store, cleanup: () => {} };
}

function fileHarness(): Harness {
  const tmp = makeTempDir("wraith-sessions-");
  let clock = 1_000;
  let counter = 0;
  const dir = tmp.file("sessions");
  const open = (): SessionStore =>
    createFileSessionStore({
      dir,
      now: () => (clock += 10),
      newId: () => `session-${++counter}`,
    });

  return { store: open(), reopen: open, cleanup: () => tmp.cleanup() };
}

const implementations: [string, () => Harness][] = [
  ["memory", memoryHarness],
  ["file", fileHarness],
];

for (const [name, make] of implementations) {
  describe(`SessionStore contract — ${name}`, () => {
    let harness: Harness;

    const open = (): SessionStore => {
      harness = make();
      return harness.store;
    };

    afterEach(() => harness?.cleanup());

    test("creates sessions with distinct ids and an empty history", async () => {
      const store = open();
      const first = await store.create();
      const second = await store.create();

      expect(first.id).not.toBe(second.id);
      expect(first.messages).toEqual([]);
      expect(first.usage).toEqual({});
      expect(first.createdAt).toBe(first.updatedAt);
    });

    test("accepts an initial history and metadata", async () => {
      const store = open();
      const created = await store.create({
        messages: [userMessage("hello")],
        meta: { source: "cli" },
      });

      expect(created.messages).toHaveLength(1);
      expect(created.meta).toEqual({ source: "cli" });
    });

    test("a session started under another is read by its id, never listed, and deleted with it", async () => {
      const store = open();
      const parent = await store.create({ messages: [userMessage("hello")] });
      const other = await store.create({ messages: [userMessage("unrelated")] });
      const child = await store.create({ id: `${parent.id}.a`, parent: parent.id, messages: [userMessage("task")] });
      const grandchild = await store.create({ id: `${child.id}.b`, parent: child.id, messages: [userMessage("t")] });
      // Not written yet where the store defers: dropped all the same.
      const quiet = await store.create({ id: `${parent.id}.c`, parent: parent.id });

      const again = harness.reopen();
      expect((await again.get(child.id))?.parent).toBe(parent.id);
      expect((await again.list()).map((summary) => summary.id).sort()).toEqual([parent.id, other.id].sort());

      expect(await store.delete(parent.id)).toBe(true);
      for (const gone of [parent, child, grandchild, quiet]) expect(await store.get(gone.id)).toBeNull();
      expect((await store.list()).map((summary) => summary.id)).toEqual([other.id]);
    });

    test("returns null for an unknown id rather than throwing", async () => {
      const store = open();
      expect(await store.get("nope")).toBeNull();
      expect(await store.records("nope")).toBeNull();
    });

    test("appends messages and reads them back", async () => {
      const store = open();
      const created = await store.create();
      await store.append(created.id, [
        { type: "message", message: userMessage("first") },
        { type: "message", message: userMessage("second") },
      ]);

      const loaded = await store.get(created.id);
      expect(loaded?.messages).toHaveLength(2);
      expect(loaded?.updatedAt).toBeGreaterThan(created.updatedAt);
    });

    test("sums usage across appends", async () => {
      const store = open();
      const created = await store.create();
      await store.append(created.id, [{ type: "usage", usage: { inputTokens: 10 } }]);
      await store.append(created.id, [
        { type: "usage", usage: { inputTokens: 5, outputTokens: 2 } },
      ]);

      expect((await store.get(created.id))?.usage).toEqual({ inputTokens: 15, outputTokens: 2 });
    });

    test("merges metadata patches", async () => {
      const store = open();
      const created = await store.create({ meta: { source: "cli", model: "a" } });
      await store.append(created.id, [{ type: "meta", meta: { model: "b" } }]);

      expect((await store.get(created.id))?.meta).toEqual({ source: "cli", model: "b" });
    });

    test("compaction replaces history with a summary plus the kept tail", async () => {
      const store = open();
      const created = await store.create({
        messages: [userMessage("one"), userMessage("two"), userMessage("three")],
      });
      await store.append(created.id, [
        {
          type: "compaction",
          summary: "we discussed numbers",
          keptMessages: 1,
          droppedMessages: 2,
          tokensBefore: 100,
          tokensAfter: 20,
        },
      ]);

      const loaded = await store.get(created.id);
      expect(loaded?.messages).toHaveLength(2);
      expect(JSON.stringify(loaded?.messages[0])).toContain("we discussed numbers");
      expect(JSON.stringify(loaded?.messages[1])).toContain("three");
    });

    test("keeps the raw log even for messages compaction hid", async () => {
      const store = open();
      const created = await store.create({ messages: [userMessage("one"), userMessage("two")] });
      await store.append(created.id, [
        {
          type: "compaction",
          summary: "gone",
          keptMessages: 0,
          droppedMessages: 2,
          tokensBefore: 10,
          tokensAfter: 1,
        },
      ]);

      const records = await store.records(created.id);
      expect(records?.filter((record) => record.type === "message")).toHaveLength(2);
    });

    test("writes a log that starts with a header, ends with a checkpoint and never reuses a seq", async () => {
      const store = open();
      const created = await store.create({ messages: [userMessage("one")] });
      await store.append(created.id, [{ type: "message", message: userMessage("two") }]);

      const records = (await store.records(created.id)) ?? [];
      expect(records[0]?.type).toBe("header");
      expect(records[records.length - 1]?.type).toBe("checkpoint");
      expect(records.map((record) => record.seq)).toEqual(records.map((_, index) => index));

      const last = records[records.length - 1];
      expect(last?.type === "checkpoint" && last.messages).toBe(2);
    });

    test("a record keeps the time it was made; the store dates only what came undated", async () => {
      const store = open();
      const created = await store.create();
      await store.append(created.id, [
        { type: "message", message: userMessage("sent earlier"), ts: 5 },
        { type: "title", title: "named now", source: "user" },
      ]);

      const records = (await harness.reopen().records(created.id)) ?? [];
      const [dated, undated, checkpoint] = records.slice(-3);
      expect(dated).toMatchObject({ type: "message", ts: 5 });
      expect(undated?.ts).toBeGreaterThan(created.createdAt);
      expect(checkpoint).toMatchObject({ type: "checkpoint", ts: undated?.ts });
      // The listing says when the session was last written, whatever its records say.
      expect((await store.list())[0]?.updatedAt).toBe(checkpoint?.ts);
    });

    // Every listed session has said something: whether one that has not is
    // listed at all belongs to the implementation.
    test("lists most recently updated first, and honours a limit", async () => {
      const store = open();
      const first = await store.create();
      const second = await store.create();
      await store.append(second.id, [{ type: "message", message: userMessage("hello") }]);
      await store.append(first.id, [
        { type: "message", message: userMessage("hi") },
        { type: "message", message: userMessage("again") },
      ]);

      const listed = await store.list();
      expect(listed.map((entry) => entry.id)).toEqual([first.id, second.id]);
      expect(listed[0]?.messageCount).toBe(2);
      expect(await store.list(1)).toHaveLength(1);
    });

    /**
     * `--continue` picks the newest session of one kind, so the kind
     * has to survive the trip through a listing. Reading it from the log
     * instead would mean opening every session on disk to answer one flag.
     */
    test("carries the session's source into the listing", async () => {
      const store = open();
      const said = [userMessage("hi")];
      await store.create({ meta: { source: "run" }, messages: said });
      await store.create({ meta: { source: "chat" }, messages: said });
      await store.create({ messages: said });

      const listed = await store.list();
      expect(listed.map((summary) => summary.source)).toEqual([undefined, "chat", "run"]);
    });

    /**
     * Worktrees of one repository share a session directory, so `--continue`
     * has to tell their sessions apart from the listing alone.
     */
    test("carries the session's checkout into the listing", async () => {
      const store = open();
      const said = [userMessage("hi")];
      await store.create({ meta: { source: "run", checkout: "/work/repo" }, messages: said });
      await store.create({ meta: { checkout: 7 }, messages: said });
      await store.create({ messages: said });

      const listed = await store.list();
      // Anything that is not a string is absent, not coerced.
      expect(listed.map((summary) => summary.checkout)).toEqual([undefined, undefined, "/work/repo"]);
    });

    /**
     * A picker shows a title, a model and a spend without opening anything
     * (format 3). Both stores answer from their running totals — the file
     * one from the checkpoint at the back of the file — so this is the test that
     * would have caught them drifting apart.
     */
    test("carries the title, the model and the bill into the listing", async () => {
      const store = open();
      const created = await store.create({ meta: { source: "run" } });
      await store.append(created.id, [
        { type: "meta", meta: { model: "vendor/model", provider: "openrouter" } },
        { type: "message", message: userMessage("Rename the config loader\nand its tests") },
        { type: "usage", usage: { costMicros: 1_250, costSource: "provider" } },
        { type: "message", message: { role: "assistant", content: "done" } },
      ]);

      const [summary] = await store.list();
      // First line of the first user turn, not the whole prompt.
      expect(summary?.title).toBe("Rename the config loader");
      expect(summary?.model).toBe("vendor/model");
      expect(summary?.provider).toBe("openrouter");
      expect(summary?.costMicros).toBe(1_250);
    });

    test("an unpriced session lists no cost rather than a zero", async () => {
      const store = open();
      const created = await store.create();
      await store.append(created.id, [
        { type: "message", message: userMessage("hi") },
        { type: "usage", usage: { inputTokens: 10 } },
      ]);

      const [summary] = await store.list();
      expect(summary?.costMicros).toBeUndefined();
    });

    test("the title survives a compaction that drops the turn it came from", async () => {
      const store = open();
      const created = await store.create();
      await store.append(created.id, [
        { type: "message", message: userMessage("the original question") },
        { type: "message", message: { role: "assistant", content: "an answer" } },
      ]);
      await store.append(created.id, [
        {
          type: "compaction",
          summary: "a summary",
          keptMessages: 1,
          droppedMessages: 1,
          tokensBefore: 100,
          tokensAfter: 10,
        },
        { type: "message", message: userMessage("a later question") },
      ]);

      // The summary re-enters as a user message; a title taken from "the first
      // user message currently in history" would silently become that one.
      const [summary] = await store.list();
      expect(summary?.title).toBe("the original question");
    });

    test("a background task's ending is part of the conversation, in the listing and after a reopen", async () => {
      const store = open();
      const created = await store.create();
      await store.append(created.id, [
        { type: "message", message: userMessage("run the tests") },
        {
          type: "task",
          id: "k3f9qa",
          state: "started",
          label: "bash(bun test)",
          toolName: "bash",
          toolCallId: "c1",
        },
        { type: "message", message: { role: "assistant", content: "started" } },
      ]);
      await store.append(created.id, [
        {
          type: "task",
          id: "k3f9qa",
          state: "finished",
          label: "bash(bun test)",
          durationMs: 2_000,
          output: { exitCode: 0 },
        },
      ]);

      const [summary] = await store.list();
      const session = await harness.reopen().get(created.id);
      // The prompt, the answer and the notice; the start adds no message.
      expect(summary?.messageCount).toBe(3);
      expect(session?.messages).toHaveLength(3);
      expect(String(session?.messages[2]?.content)).toContain("Background task k3f9qa finished");
      expect(summary?.title).toBe("run the tests");
    });

    test("reports whether a delete removed anything", async () => {
      const store = open();
      const created = await store.create();

      expect(await store.delete(created.id)).toBe(true);
      expect(await store.delete(created.id)).toBe(false);
      expect(await store.get(created.id)).toBeNull();
    });

    test("refuses to append to a session that does not exist", async () => {
      const store = open();
      const failure = await store
        .append("nope", [{ type: "message", message: userMessage("hi") }])
        .then(
          () => null,
          (error: unknown) => error,
        );

      expect(isAgentError(failure) && failure.code).toBe("session/not-found");
    });

    test("refuses to create a session whose id is taken", async () => {
      const store = open();
      const created = await store.create();
      const failure = await store.create({ id: created.id }).then(
        () => null,
        (error: unknown) => error,
      );

      expect(isAgentError(failure) && failure.code).toBe("session/exists");
    });

    test("hands out detached copies, so a caller cannot mutate the store", async () => {
      const store = open();
      const created = await store.create();
      created.messages.push(userMessage("sneaky"));
      created.meta.injected = true;

      const loaded = await store.get(created.id);
      expect(loaded?.messages).toEqual([]);
      expect(loaded?.meta).toEqual({});
    });

    test("detaches the messages themselves, not just the array holding them", async () => {
      const store = open();
      const created = await store.create();
      await store.append(created.id, [{ type: "message", message: userMessage("original") }]);

      const first = await store.get(created.id);
      const message = first?.messages[0];
      if (message !== undefined) message.content = "tampered";

      expect(JSON.stringify((await store.get(created.id))?.messages)).toContain("original");
    });

    test("a fresh handle sees everything the previous one wrote", async () => {
      const store = open();
      const created = await store.create({ meta: { source: "cli" } });
      await store.append(created.id, [
        { type: "message", message: userMessage("survives a restart") },
        { type: "usage", usage: { totalTokens: 42 } },
      ]);

      const reopened = harness.reopen();
      const loaded = await reopened.get(created.id);
      expect(loaded?.messages).toHaveLength(1);
      expect(loaded?.usage).toEqual({ totalTokens: 42 });
      expect(loaded?.meta).toEqual({ source: "cli" });
      expect((await reopened.list()).map((entry) => entry.id)).toEqual([created.id]);
    });

    test("keeps appending correctly after a reopen", async () => {
      const store = open();
      const created = await store.create();
      await store.append(created.id, [{ type: "message", message: userMessage("before") }]);

      const reopened = harness.reopen();
      await reopened.append(created.id, [{ type: "message", message: userMessage("after") }]);

      const records = (await reopened.records(created.id)) ?? [];
      expect(records.map((record) => record.seq)).toEqual(records.map((_, index) => index));
      expect((await reopened.get(created.id))?.messages).toHaveLength(2);
    });

    // A host that appends a title while a run writes its records does exactly this.
    test("appends made at once land one after another, each with its own seq", async () => {
      const store = open();
      const created = await store.create({ messages: [userMessage("one")] });
      await Promise.all([
        store.append(created.id, [{ type: "message", message: userMessage("two") }]),
        store.append(created.id, [{ type: "message", message: userMessage("three") }]),
      ]);
      await store.append(created.id, [{ type: "message", message: userMessage("four") }]);

      const records = (await harness.reopen().records(created.id)) ?? [];
      expect(records.map((record) => record.seq)).toEqual(records.map((_, index) => index));
      const last = records[records.length - 1];
      expect(last?.type === "checkpoint" && last.messages).toBe(4);
    });
  });
}
