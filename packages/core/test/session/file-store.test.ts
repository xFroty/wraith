import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type TempDir, makeTempDir } from "@wraith-ai/testing";
import { userMessage } from "../../src/agent/messages";
import { isAgentError } from "../../src/errors";
import {
  createFileSessionStore,
  sessionSideDir,
  subagentSessionStore,
} from "../../src/session/file-store";
import { SESSION_FORMAT_VERSION } from "../../src/session/format";

/**
 * What only the file implementation can get wrong: half-written lines, files
 * from a newer build, and anything else that shares the directory.
 */

let tmp: TempDir | undefined;

afterEach(() => {
  tmp?.cleanup();
  tmp = undefined;
});

function store(subdirectory = "sessions") {
  tmp = makeTempDir("wraith-file-store-");
  const dir = tmp.file(subdirectory);
  let clock = 1_000;
  let counter = 0;
  const open = () =>
    createFileSessionStore({ dir, now: () => (clock += 10), newId: () => `session-${++counter}` });
  return { dir, open, file: (id: string) => `${dir}/${id}.jsonl` };
}

function header(overrides: Record<string, unknown> = {}): string {
  return `${JSON.stringify({
    seq: 0,
    ts: 1_000,
    type: "header",
    formatVersion: SESSION_FORMAT_VERSION,
    sdkMajor: 7,
    id: "handmade",
    createdAt: 1_000,
    meta: {},
    ...overrides,
  })}\n`;
}

describe("createFileSessionStore", () => {
  test("creates the session directory on first write", async () => {
    const { open } = store("nested/deeper/sessions");
    const created = await open().create();
    expect(created.id).toBe("session-1");
  });

  test("one file per session, named by id", async () => {
    const { open, file } = store();
    const created = await open().create({ messages: [userMessage("hello")] });

    const lines = readFileSync(file(created.id), "utf8").trim().split("\n");
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[0] ?? "").type).toBe("header");
    expect(JSON.parse(lines[2] ?? "").type).toBe("checkpoint");
  });

  test("recovers from a write cut off mid-line", async () => {
    const { open, file } = store();
    const first = open();
    const created = await first.create();
    await first.append(created.id, [{ type: "message", message: userMessage("complete") }]);

    // A process killed between two write() calls leaves exactly this.
    appendFileSync(file(created.id), '{"seq":99,"ts":1,"type":"mess');

    const reopened = open();
    await reopened.append(created.id, [{ type: "message", message: userMessage("after crash") }]);

    const loaded = await reopened.get(created.id);
    expect(loaded?.messages).toHaveLength(2);

    const records = (await reopened.records(created.id)) ?? [];
    expect(records.map((record) => record.seq)).toEqual(records.map((_, index) => index));
  });

  test("reads a log whose last line was lost, without repairing it first", async () => {
    const { open, file } = store();
    const created = await open().create({ messages: [userMessage("kept")] });
    appendFileSync(file(created.id), '{"seq":99,"ts":1,"type":"mess');

    expect((await open().get(created.id))?.messages).toHaveLength(1);
  });

  test("a damaged line in the middle is corruption, not a lost tail", async () => {
    const { open, dir } = store();
    tmp?.write({ "sessions/broken.jsonl": `${header()}not json\n{"seq":2,"ts":2,"type":"meta"}\n` });
    expect(dir).toContain("sessions");

    const failure = await open()
      .get("broken")
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(isAgentError(failure) && failure.code).toBe("session/corrupt");
  });

  test("a session from a newer build says so instead of half-loading", async () => {
    const { open } = store();
    tmp?.write({
      "sessions/future.jsonl": header({ formatVersion: SESSION_FORMAT_VERSION + 1, id: "future" }),
    });

    const failure = await open()
      .get("future")
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(isAgentError(failure) && failure.code).toBe("session/unsupported-version");
    expect(isAgentError(failure) && failure.message).toContain("wraith");
  });

  test("ignores files that are not session logs", async () => {
    const { open } = store();
    const created = await open().create({ messages: [userMessage("hello")] });
    tmp?.write({ "sessions/notes.txt": "hello", "sessions/README.md": "hi" });

    expect((await open().list()).map((entry) => entry.id)).toEqual([created.id]);
  });

  test("refuses ids that would escape the session directory", async () => {
    const { open } = store();
    const failure = await open()
      .get("../../etc/passwd")
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(isAgentError(failure) && failure.code).toBe("session/not-found");
  });

  /**
   * `--session <id>` makes two writers one `&` away, and interleaved records
   * are the one failure that survives as a plausible-looking log. Detection
   * cannot prevent the race, but it stops this process from adding to it.
   */
  test("appending after another writer touched the file is refused", async () => {
    const { open, file } = store();
    const sessions = open();
    const created = await sessions.create({ messages: [userMessage("first")] });

    // Its own cursor is warm, so the growth below is invisible to it until
    // the size check — exactly the shape of a second process appending.
    appendFileSync(
      file(created.id),
      `${JSON.stringify({ seq: 99, ts: 2_000, type: "message", message: userMessage("from elsewhere") })}\n`,
    );

    const failure = await sessions.append(created.id, [{ type: "message", message: userMessage("mine") }]).then(
      () => null,
      (error: unknown) => error,
    );

    expect(isAgentError(failure) && failure.code).toBe("session/concurrent-write");
  });

  test("the refusal drops the stale cursor, so a retry picks up the new tail", async () => {
    const { open, file } = store();
    const sessions = open();
    const created = await sessions.create({ messages: [userMessage("first")] });

    appendFileSync(
      file(created.id),
      `${JSON.stringify({ seq: 99, ts: 2_000, type: "message", message: userMessage("from elsewhere") })}\n`,
    );

    await sessions.append(created.id, [{ type: "message", message: userMessage("mine") }]).catch(() => {});
    await sessions.append(created.id, [{ type: "message", message: userMessage("mine") }]);

    const session = await sessions.get(created.id);
    expect(session?.messages.map((message) => message.content)).toEqual([
      "first",
      "from elsewhere",
      "mine",
    ]);
    // The other writer left no checkpoint, so the totals are counted, not read.
    expect((await sessions.list())[0]?.messageCount).toBe(3);
  });

  test("generated ids sort chronologically and carry the date", async () => {
    tmp = makeTempDir("wraith-file-store-");
    const sessions = createFileSessionStore({
      dir: tmp.file("sessions"),
      now: () => Date.UTC(2026, 7, 24, 15, 30, 12),
    });

    const created = await sessions.create();
    expect(created.id).toMatch(/^20260824-153012-[0-9a-z]{6}$/);
  });
});

/**
 * A file opens with the first message. `wraith chat` creates a session
 * on start and on every `/new`, so starting one and leaving used to leave a log
 * with nothing in it — 28 of 72 on one disk — and `--continue` picked that over
 * the last real conversation.
 */
describe("a session nobody has written in", () => {
  test("leaves no file and no listing, yet reads back in this instance", async () => {
    const { open, file } = store();
    const sessions = open();
    const created = await sessions.create({ meta: { source: "chat" } });

    expect(existsSync(file(created.id))).toBe(false);
    expect(await sessions.list()).toEqual([]);
    expect((await sessions.get(created.id))?.meta).toEqual({ source: "chat" });
    expect((await sessions.records(created.id))?.[0]?.type).toBe("header");
    // Another process has nothing to find.
    expect(await open().get(created.id)).toBeNull();
  });

  test("a title waits with the header, and the first message writes both at once", async () => {
    const { open, file } = store();
    const sessions = open();
    const created = await sessions.create();

    await sessions.append(created.id, [{ type: "title", title: "Named early", source: "user" }]);
    expect(existsSync(file(created.id))).toBe(false);

    await sessions.append(created.id, [{ type: "message", message: userMessage("hello") }]);
    const records = (await open().records(created.id)) ?? [];
    expect(records.map((record) => record.type)).toEqual([
      "header",
      "checkpoint",
      "title",
      "checkpoint",
      "message",
      "checkpoint",
    ]);
    expect(records.map((record) => record.seq)).toEqual(records.map((_, index) => index));
    expect((await open().list())[0]?.title).toBe("Named early");

    // And from then on it is an ordinary log.
    await sessions.append(created.id, [{ type: "message", message: userMessage("again") }]);
    expect((await open().get(created.id))?.messages).toHaveLength(2);
  });

  test("can be deleted, and is gone for good", async () => {
    const { open } = store();
    const sessions = open();
    const created = await sessions.create();

    expect(await sessions.delete(created.id)).toBe(true);
    expect(await sessions.get(created.id)).toBeNull();
    const failure = await sessions
      .append(created.id, [{ type: "message", message: userMessage("late") }])
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(isAgentError(failure) && failure.code).toBe("session/not-found");
  });

  /** The log names these files, so they go when it goes. */
  test("deleting a session takes what was kept beside its log", async () => {
    const { dir, open } = store();
    const sessions = open();
    const created = await sessions.create({ messages: [userMessage("hello")] });
    const other = await sessions.create({ messages: [userMessage("other")] });

    const kept = join(sessionSideDir(dir, created.id), "tool-results", "bash-1.txt");
    const untouched = join(sessionSideDir(dir, other.id), "tool-results", "bash-2.txt");
    for (const file of [kept, untouched]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "saved output", "utf8");
    }

    // A directory beside the logs is not a session.
    expect((await sessions.list()).map((summary) => summary.id).sort()).toEqual([created.id, other.id]);

    expect(await sessions.delete(created.id)).toBe(true);
    expect(existsSync(sessionSideDir(dir, created.id))).toBe(false);
    expect(existsSync(untouched)).toBe(true);
  });

  /**
   * An agent a session started is not a session to pick or resume: its log
   * names a task from another model as its first message, and it has nobody
   * to report to once its parent is gone.
   */
  test("the agents a session started are kept beside it: never listed, and deleted with it", async () => {
    const { dir, open } = store();
    const sessions = open();
    const parent = await sessions.create({ messages: [userMessage("hello")] });

    const agents = subagentSessionStore({ dir, parentId: parent.id });
    const agent = await agents.create({ id: "agent-7", messages: [userMessage("the task")] });

    expect(existsSync(join(dir, parent.id, "subagents", "agent-7.jsonl"))).toBe(true);
    expect((await agents.get(agent.id))?.messages).toHaveLength(1);
    expect((await sessions.list()).map((summary) => summary.id)).toEqual([parent.id]);
    expect(await sessions.get("agent-7")).toBeNull();

    expect(await sessions.delete(parent.id)).toBe(true);
    expect(await agents.get(agent.id)).toBeNull();
  });

  test("the directory beside a log cannot be steered out of the store", () => {
    const { dir } = store();
    for (const id of ["..", "a/b", "a\\b", ""]) {
      expect(() => sessionSideDir(dir, id)).toThrow();
    }
  });

  test("hands out copies, so a caller cannot rewrite what is still to be written", async () => {
    const { open } = store();
    const sessions = open();
    const created = await sessions.create({ meta: { source: "chat" } });

    const handed = await sessions.records(created.id);
    const first = handed?.[0];
    if (first?.type === "header") first.meta.source = "tampered";

    expect((await sessions.get(created.id))?.meta).toEqual({ source: "chat" });
  });

  test("an id taken on disk is refused at create, not at the first message", async () => {
    const { dir } = store();
    const fixed = () => createFileSessionStore({ dir, newId: () => "taken" });
    await fixed().create({ messages: [userMessage("here first")] });

    // Another process, with nothing in memory, picks the same id.
    const failure = await fixed()
      .create()
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(isAgentError(failure) && failure.code).toBe("session/exists");
  });
});
