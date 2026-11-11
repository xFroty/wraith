import assert from "node:assert/strict";
import {
  createMemorySessionBackend,
  createSessionStore,
  isAgentError,
  userMessage,
  type SessionBackend,
  type SessionEnds,
  type SessionRecord,
} from "@wraith-ai/core";

export interface SessionBackendHarness {
  backend: SessionBackend;
  /** A second handle on the same data, as a restarted process would see it. */
  reopen(): SessionBackend;
  cleanup?(): void | Promise<void>;
}

/** One rule of the contract. `run` builds its own harness and throws when the rule is broken. */
export interface SessionBackendCheck {
  name: string;
  run(): Promise<void>;
}

/** A real log for `id`: a header, then one message per text, each append closed by a checkpoint. */
async function logOf(id: string, texts: readonly string[]): Promise<SessionRecord[]> {
  let clock = 1_000;
  const scratch = createSessionStore(createMemorySessionBackend(), {
    newId: () => id,
    now: () => (clock += 10),
  });
  await scratch.create();
  for (const text of texts) {
    await scratch.append(id, [{ type: "message", message: userMessage(text) }]);
  }
  return (await scratch.records(id)) ?? [];
}

async function codeOf(attempt: Promise<unknown>): Promise<string | null> {
  return attempt.then(
    () => null,
    (error: unknown) => (isAgentError(error) ? error.code : String(error)),
  );
}

/**
 * What every `SessionBackend` owes `createSessionStore`, as checks any test
 * runner can run: `for (const check of sessionBackendContract(make))
 * test(check.name, check.run)`. A backend that passes can replace the file
 * and memory ones under a store.
 */
export function sessionBackendContract(
  make: () => SessionBackendHarness | Promise<SessionBackendHarness>,
): SessionBackendCheck[] {
  const check = (
    name: string,
    body: (harness: SessionBackendHarness) => Promise<void>,
  ): SessionBackendCheck => ({
    name,
    async run() {
      const harness = await make();
      try {
        await body(harness);
      } finally {
        await harness.cleanup?.();
      }
    },
  });

  return [
    check("keeps a new session's records and hands them back unchanged", async ({ backend }) => {
      const log = await logOf("one", ["hello"]);
      await backend.create("one", log);

      assert.deepEqual(await backend.read("one"), log);
      assert.deepEqual(await backend.ends("one"), { first: log[0], last: log[log.length - 1] });
    }),

    check("an unknown id reads as nothing", async ({ backend }) => {
      assert.equal(await backend.read("nope"), null);
      assert.equal(await backend.ends("nope"), null);
      assert.equal(await backend.delete("nope"), false);
    }),

    check("refuses to create over a taken id, and leaves what was there", async ({ backend }) => {
      const log = await logOf("one", ["hello"]);
      await backend.create("one", log);

      const other = await logOf("one", ["someone else"]);
      assert.equal(await codeOf(backend.create("one", other)), "session/exists");
      assert.deepEqual(await backend.read("one"), log);
    }),

    check("refuses to append to an unknown id", async ({ backend }) => {
      const log = await logOf("nope", ["hello"]);
      assert.equal(await codeOf(backend.append("nope", log.slice(2))), "session/not-found");
      assert.equal(await backend.read("nope"), null);
    }),

    check("appends after what it already keeps, in the order given", async ({ backend }) => {
      const log = await logOf("one", ["first", "second"]);
      await backend.create("one", log.slice(0, 2));
      await backend.append("one", log.slice(2, 4));
      await backend.append("one", log.slice(4));

      assert.deepEqual(await backend.read("one"), log);
      assert.deepEqual((await backend.ends("one"))?.last, log[log.length - 1]);
    }),

    check("lists the ends of every session", async ({ backend }) => {
      const older = await logOf("older", ["hello"]);
      const newer = await logOf("newer", ["hi"]);
      await backend.create("older", older);
      await backend.create("newer", newer.slice(0, 2));
      await backend.append("newer", newer.slice(2));

      const idOf = ({ first }: SessionEnds): string => (first.type === "header" ? first.id : "");
      const listed = await backend.list();
      assert.deepEqual(listed.map(idOf).sort(), ["newer", "older"]);
      assert.deepEqual(listed.find((ends) => idOf(ends) === "older"), {
        first: older[0],
        last: older[older.length - 1],
      });

      // A limit may be ignored; honoured, it keeps the session written to last.
      const limited = await backend.list(1);
      assert.deepEqual(limited.find((ends) => idOf(ends) === "newer")?.last, newer[newer.length - 1]);
    }),

    check("a deleted session is gone", async ({ backend }) => {
      await backend.create("one", await logOf("one", ["hello"]));

      assert.equal(await backend.delete("one"), true);
      assert.equal(await backend.read("one"), null);
      assert.deepEqual(await backend.list(), []);
      assert.equal(await backend.delete("one"), false);
    }),

    check("keeps its own copy, whatever the caller does to the records", async ({ backend }) => {
      const log = await logOf("one", ["original"]);
      const expected = structuredClone(log);
      await backend.create("one", log);

      for (const records of [log, (await backend.read("one")) ?? []]) {
        const message = records[2];
        if (message?.type === "message") message.message.content = "tampered";
      }
      assert.deepEqual(await backend.read("one"), expected);
    }),

    check("a second handle sees what the first wrote, and appends after it", async (harness) => {
      const log = await logOf("one", ["before", "after"]);
      await harness.backend.create("one", log.slice(0, 4));

      const reopened = harness.reopen();
      assert.deepEqual(await reopened.read("one"), log.slice(0, 4));
      assert.equal((await reopened.list()).length, 1);

      await reopened.append("one", log.slice(4));
      assert.deepEqual(await reopened.read("one"), log);
    }),

    check("carries a store across a restart: seq goes on and the totals with it", async (harness) => {
      const first = createSessionStore(harness.backend);
      const created = await first.create({ messages: [userMessage("before")] });
      await first.append(created.id, [{ type: "usage", usage: { inputTokens: 10 } }]);

      const second = createSessionStore(harness.reopen());
      await second.append(created.id, [
        { type: "message", message: userMessage("after") },
        { type: "usage", usage: { inputTokens: 5 } },
      ]);

      const records = (await second.records(created.id)) ?? [];
      assert.deepEqual(
        records.map((record) => record.seq),
        records.map((_, index) => index),
      );
      const session = await second.get(created.id);
      assert.equal(session?.messages.length, 2);
      assert.deepEqual(session?.usage, { inputTokens: 15 });
      assert.equal((await second.list())[0]?.messageCount, 2);
    }),
  ];
}
