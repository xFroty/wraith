import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
import { type TempDir, makeTempDir } from "@wraith-ai/testing";
import { userMessage } from "../../src/agent/messages";
import { isAgentError } from "../../src/errors";
import { createFileSessionStore } from "../../src/session/file-store";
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
    const created = await open().create();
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
    const created = await sessions.create();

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
    const created = await sessions.create();

    appendFileSync(
      file(created.id),
      `${JSON.stringify({ seq: 99, ts: 2_000, type: "message", message: userMessage("from elsewhere") })}\n`,
    );

    await sessions.append(created.id, [{ type: "message", message: userMessage("mine") }]).catch(() => {});
    await sessions.append(created.id, [{ type: "message", message: userMessage("mine") }]);

    const session = await sessions.get(created.id);
    expect(session?.messages.map((message) => message.content)).toEqual([
      "from elsewhere",
      "mine",
    ]);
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
