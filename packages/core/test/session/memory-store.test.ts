import { describe, expect, test } from "bun:test";
import { createMemorySessionStore } from "../../src/session/memory-store";
import { userMessage } from "../../src/agent/messages";

/**
 * The full contract suite, run against every implementation, arrives with the
 * file store in M4. These cover the behaviour the loop already relies on.
 */

function store() {
  let clock = 1_000;
  return createMemorySessionStore({ now: () => (clock += 10) });
}

describe("createMemorySessionStore", () => {
  test("creates sessions with distinct ids and an empty history", async () => {
    const sessions = store();
    const first = await sessions.create();
    const second = await sessions.create();

    expect(first.id).not.toBe(second.id);
    expect(first.messages).toEqual([]);
    expect(first.usage).toEqual({});
  });

  test("accepts an initial history and metadata", async () => {
    const sessions = store();
    const created = await sessions.create({
      messages: [userMessage("hello")],
      meta: { source: "cli" },
    });

    expect(created.messages).toHaveLength(1);
    expect(created.meta).toEqual({ source: "cli" });
  });

  test("round-trips a saved session", async () => {
    const sessions = store();
    const created = await sessions.create();
    created.messages.push(userMessage("hello"));
    await sessions.save(created);

    const loaded = await sessions.get(created.id);
    expect(loaded?.messages).toHaveLength(1);
  });

  test("returns null for an unknown id rather than throwing", async () => {
    expect(await store().get("nope")).toBeNull();
  });

  test("stores detached copies, so a caller cannot mutate the store", async () => {
    const sessions = store();
    const created = await sessions.create();
    await sessions.save(created);

    created.messages.push(userMessage("sneaky"));

    const loaded = await sessions.get(created.id);
    expect(loaded?.messages).toEqual([]);
  });

  test("lists most recently updated first, and honours a limit", async () => {
    const sessions = store();
    const first = await sessions.create();
    const second = await sessions.create();
    await sessions.save(first);

    const listed = await sessions.list();
    expect(listed.map((entry) => entry.id)).toEqual([first.id, second.id]);
    expect(await sessions.list(1)).toHaveLength(1);
  });

  test("reports whether a delete removed anything", async () => {
    const sessions = store();
    const created = await sessions.create();

    expect(await sessions.delete(created.id)).toBe(true);
    expect(await sessions.delete(created.id)).toBe(false);
    expect(await sessions.get(created.id)).toBeNull();
  });
});
