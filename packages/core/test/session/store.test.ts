import { describe, expect, test } from "bun:test";
import { userMessage } from "../../src/agent/messages";
import { AgentError, isAgentError } from "../../src/errors";
import type { SessionBackend } from "../../src/session/backend";
import { createMemorySessionBackend } from "../../src/session/memory-store";
import { createSessionStore } from "../../src/session/store";

/**
 * What `createSessionStore` decides on its own, whatever keeps the records:
 * when a session first reaches the backend, and what it trusts after a write
 * the backend refused.
 */

describe("createSessionStore", () => {
  test("a backend that cuts the list at the limit is asked again when agents' sessions filled it", async () => {
    const inner = createMemorySessionBackend();
    // As a database would: the sessions written last, and no more than asked for.
    const backend: SessionBackend = {
      ...inner,
      list: async (limit) => (await inner.list()).reverse().slice(0, limit),
    };
    const store = createSessionStore(backend);
    const parent = await store.create({ messages: [userMessage("hello")] });
    for (const name of ["a", "b"]) {
      await store.create({ id: `${parent.id}.${name}`, parent: parent.id, messages: [userMessage("task")] });
    }

    expect((await store.list(2)).map((summary) => summary.id)).toEqual([parent.id]);
  });

  test("keeps a session from create(), so another instance finds one nobody wrote in", async () => {
    const backend = createMemorySessionBackend();
    const created = await createSessionStore(backend).create({ meta: { source: "server" } });

    const elsewhere = createSessionStore(backend);
    expect((await elsewhere.get(created.id))?.meta).toEqual({ source: "server" });
    expect((await elsewhere.list()).map((summary) => summary.id)).toEqual([created.id]);
  });

  test("deferring holds a session back until its first message", async () => {
    const backend = createMemorySessionBackend();
    const store = createSessionStore(backend, { deferUntilFirstMessage: true });
    const created = await store.create();
    await store.append(created.id, [{ type: "title", title: "Named early", source: "user" }]);

    expect(await backend.read(created.id)).toBeNull();
    expect((await store.get(created.id))?.id).toBe(created.id);

    await store.append(created.id, [{ type: "message", message: userMessage("hello") }]);
    const kept = (await backend.read(created.id)) ?? [];
    expect(kept.map((record) => record.type)).toEqual([
      "header",
      "checkpoint",
      "title",
      "checkpoint",
      "message",
      "checkpoint",
    ]);
  });

  test("a backend is handed records already numbered, dated and closed by a checkpoint", async () => {
    const handed: unknown[] = [];
    const memory = createMemorySessionBackend();
    const backend: SessionBackend = {
      ...memory,
      append: async (id, records) => {
        handed.push(...records);
        return memory.append(id, records);
      },
    };
    const store = createSessionStore(backend, { now: () => 2_000 });
    const created = await store.create();
    await store.append(created.id, [{ type: "message", message: userMessage("hi"), ts: 5 }]);

    expect(handed).toMatchObject([
      { seq: 2, ts: 5, type: "message" },
      { seq: 3, ts: 2_000, type: "checkpoint", messages: 1 },
    ]);
  });

  test("after a refused write the next append starts from what the backend really holds", async () => {
    const memory = createMemorySessionBackend();
    let refuse = false;
    const backend: SessionBackend = {
      ...memory,
      append: async (id, records) => {
        if (refuse) {
          throw new AgentError("session/concurrent-write", "Someone else wrote.", { details: { id } });
        }
        return memory.append(id, records);
      },
    };
    const store = createSessionStore(backend);
    const created = await store.create({ messages: [userMessage("first")] });

    // Another writer adds a turn this store has not seen, then our write is refused.
    await createSessionStore(memory).append(created.id, [
      { type: "message", message: userMessage("from elsewhere") },
    ]);
    refuse = true;
    const failure = await store
      .append(created.id, [{ type: "message", message: userMessage("mine") }])
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(isAgentError(failure) && failure.code).toBe("session/concurrent-write");

    refuse = false;
    await store.append(created.id, [{ type: "message", message: userMessage("mine") }]);
    const records = (await store.records(created.id)) ?? [];
    expect(records.map((record) => record.seq)).toEqual(records.map((_, index) => index));
    expect((await store.list())[0]?.messageCount).toBe(3);
  });
});
