import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { makeTempDir, sequentialIds, toolContext, type TempDir } from "@wraith-ai/testing";
import { createInbox } from "../../src/agent/inbox";
import { isAgentError } from "../../src/errors";
import { toPosix } from "../../src/paths";
import { describeTools } from "../../src/tools/describe";
import {
  TASK_TAIL_BYTES,
  TASK_WAIT_NAME,
  createTaskRegistry,
  taskStopTool,
  taskWaitTool,
  type TaskRegistryOptions,
} from "../../src/tools/tasks";

/**
 * L3 — calls that outlive their turn, on a real directory.
 *
 * The assertions are on the record a task leaves, and on who it says ended
 * the task: "it is no longer running" is true of every ending alike.
 */

let tmp: TempDir | undefined;

afterEach(() => {
  tmp?.cleanup();
  tmp = undefined;
});

/** A promise the test settles when it chooses, standing in for a slow tool. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

/** Long enough for a settled promise's handlers to have run. */
const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function harness(over: Partial<TaskRegistryOptions> = {}) {
  tmp = makeTempDir("wraith-tasks-");
  let clock = 1_000;
  const inbox = createInbox();
  const tasks = createTaskRegistry({
    dir: tmp.file("tasks"),
    inbox,
    newId: sequentialIds(),
    now: () => clock,
    ...over,
  });
  return {
    inbox,
    tasks,
    dir: tmp.file("tasks"),
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const spec = { toolName: "bash", toolCallId: "c1", label: "bash(bun test)", log: false };

describe("a call that may outlive its turn", () => {
  test("is nobody's business until it leaves the foreground", () => {
    const { inbox, tasks } = harness();
    tasks.open(spec);

    expect(tasks.list()).toEqual([]);
    expect(inbox.take()).toEqual([]);
  });

  test("going to the background is recorded, and is not worth a run by itself", () => {
    const { inbox, tasks } = harness();
    const task = tasks.open(spec);
    task.background(deferred().promise);

    expect(inbox.wakes()).toBe(false);
    expect(inbox.take()).toEqual([
      {
        type: "task",
        id: "task-1",
        state: "started",
        label: "bash(bun test)",
        toolName: "bash",
        toolCallId: "c1",
      },
    ]);
    expect(tasks.list().map((entry) => [entry.id, entry.status])).toEqual([["task-1", "running"]]);
    expect(tasks.list()[0]?.endedAt).toBeUndefined();
    expect(task.context.background).toBe(true);
  });

  test("ended in the foreground, it is forgotten", () => {
    const { inbox, tasks } = harness();
    const task = tasks.open(spec);
    task.discard();
    task.background(deferred().promise);

    expect(tasks.list()).toEqual([]);
    expect(inbox.take()).toEqual([]);
  });
});

describe("a task ending", () => {
  test("with a result: recorded with what came back and how long it took, and worth a run", async () => {
    const { inbox, tasks, advance } = harness();
    const work = deferred<unknown>();
    tasks.open(spec).background(work.promise);
    inbox.take();

    advance(2_500);
    work.resolve({ exitCode: 0 });
    await settled();

    expect(inbox.wakes()).toBe(true);
    expect(inbox.take()).toEqual([
      {
        type: "task",
        id: "task-1",
        state: "finished",
        label: "bash(bun test)",
        durationMs: 2_500,
        output: { exitCode: 0 },
      },
    ]);
    expect(tasks.list().map((entry) => entry.status)).toEqual(["finished"]);
    // When it ended, so a list can say how long it ran rather than how long ago it started.
    expect(tasks.list()[0]).toMatchObject({ startedAt: 1_000, endedAt: 3_500 });
  });

  test("with an error: recorded as a failure, with the error as the model will read it", async () => {
    const { inbox, tasks } = harness();
    const work = deferred<unknown>();
    tasks.open(spec).background(work.promise);
    inbox.take();

    work.reject(new Error("the cluster refused"));
    await settled();

    expect(inbox.wakes()).toBe(true);
    expect(inbox.take()).toMatchObject([
      { state: "failed", error: { code: "unknown", message: "the cluster refused" } },
    ]);
  });

  test("stopped: recorded at once with who stopped it, and what it does afterwards adds nothing", async () => {
    const { inbox, tasks } = harness();
    const work = deferred<unknown>();
    const task = tasks.open(spec);
    task.background(work.promise);
    inbox.take();

    expect(tasks.stop("task-1", "user")).toBe(true);

    expect(task.signal.aborted).toBe(true);
    // No waiting for the tool to notice: a host can empty the inbox right away.
    expect(inbox.take()).toMatchObject([{ state: "stopped", by: "user" }]);
    expect(inbox.wakes()).toBe(false);

    work.reject(new Error("killed"));
    await settled();
    expect(inbox.take()).toEqual([]);
    expect(tasks.list().map((entry) => entry.status)).toEqual(["stopped"]);
  });

  test("only what is running in the background can be stopped by its id", async () => {
    const { tasks } = harness();
    const work = deferred<unknown>();
    tasks.open(spec);
    expect(tasks.stop("task-1", "model")).toBe(false);

    tasks.open(spec).background(work.promise);
    work.resolve("done");
    await settled();

    expect(tasks.stop("task-2", "model")).toBe(false);
    expect(tasks.stop("nope", "model")).toBe(false);
  });

  test("closing stops what is left, on the host's account, and leaves the records waiting", () => {
    const { inbox, tasks } = harness();
    const first = tasks.open(spec);
    const second = tasks.open({ ...spec, label: "bash(bun run dev)" });
    const foreground = tasks.open(spec);
    first.background(deferred().promise);
    second.background(deferred().promise);
    inbox.take();

    tasks.close();

    expect(inbox.take()).toMatchObject([
      { id: "task-1", state: "stopped", by: "host" },
      { id: "task-2", state: "stopped", by: "host" },
    ]);
    expect([first, second, foreground].map((task) => task.signal.aborted)).toEqual([true, true, true]);
  });

  test("tells whoever is watching the list each time it changes", async () => {
    const { tasks } = harness();
    let changes = 0;
    const leave = tasks.subscribe(() => {
      changes += 1;
    });
    const work = deferred<unknown>();

    tasks.open(spec).background(work.promise);
    work.resolve("done");
    await settled();
    expect(changes).toBe(2);

    leave();
    tasks.open(spec).background(deferred().promise);
    expect(changes).toBe(2);
  });
});

describe("a task's log", () => {
  const logging = { ...spec, log: true };

  test("is a file from the moment the task is in the background, so its path can be read at once", () => {
    const { tasks, dir } = harness();
    const task = tasks.open(logging);

    expect(task.outputPath).toBe(toPosix(`${dir}/task-1.log`));
    expect(existsSync(`${dir}/task-1.log`)).toBe(false);

    task.background(deferred().promise);
    expect(existsSync(`${dir}/task-1.log`)).toBe(true);
  });

  test("takes what the tool writes from the first byte, and gives its end back", () => {
    const { tasks, dir } = harness();
    const task = tasks.open(logging);
    task.context.write("Local: http://localhost:5173/\n");
    task.context.write(new TextEncoder().encode("ready\n"));

    expect(task.output()).toBe("Local: http://localhost:5173/\nready\n");
    expect(readFileSync(`${dir}/task-1.log`, "utf8")).toBe("Local: http://localhost:5173/\nready\n");
  });

  test("a task without one ignores what is written", () => {
    const { tasks, dir } = harness();
    const task = tasks.open(spec);
    task.context.write("nobody keeps this");

    expect(task.outputPath).toBeUndefined();
    expect(task.output()).toBe("");
    expect(existsSync(dir)).toBe(false);
  });

  test("when it ends, the file stays where the model was told it is, and the record says so", async () => {
    const { inbox, tasks, dir } = harness();
    const work = deferred<unknown>();
    const task = tasks.open(logging);
    task.context.write("3 pass\n1 fail\n");
    task.background(work.promise);
    inbox.take();

    work.resolve({ exitCode: 1 });
    await settled();

    expect(inbox.take()).toMatchObject([
      { state: "finished", tail: "3 pass\n1 fail\n", bytes: 14, outputPath: toPosix(`${dir}/task-1.log`) },
    ]);
    expect(readFileSync(`${dir}/task-1.log`, "utf8")).toBe("3 pass\n1 fail\n");
  });

  test("too big for the record, the record carries the end and the file all of it", async () => {
    const { inbox, tasks, dir } = harness();
    const work = deferred<unknown>();
    const task = tasks.open(logging);
    const line = `${"x".repeat(99)}\n`;
    for (let index = 0; index < 100; index += 1) task.context.write(line);
    task.context.write("the last line\n");
    task.background(work.promise);
    inbox.take();

    work.resolve({ exitCode: 0 });
    await settled();

    const [record] = inbox.take() as unknown as [{ tail: string; bytes: number; outputPath: string }];
    expect(record.outputPath).toBe(toPosix(`${dir}/task-1.log`));
    expect(record.bytes).toBe(100 * 100 + 14);
    expect(record.tail.endsWith("the last line\n")).toBe(true);
    // Whole lines only, and no more than the notice is meant to carry.
    expect(record.tail.startsWith("x")).toBe(true);
    expect(new TextEncoder().encode(record.tail).length).toBeLessThanOrEqual(TASK_TAIL_BYTES);
    expect(readFileSync(record.outputPath, "utf8").length).toBe(record.bytes);
  });

  test("a stopped task keeps what it had written", () => {
    const { inbox, tasks } = harness();
    const task = tasks.open(logging);
    task.context.write("listening on 5173\n");
    task.background(deferred().promise);
    inbox.take();

    tasks.stop("task-1", "user");
    task.context.write("too late to matter\n");

    expect(inbox.take()).toMatchObject([
      { state: "stopped", tail: "listening on 5173\n", bytes: 18 },
    ]);
  });

  test("a stopped task with a long log says how much of it the notice shows", () => {
    const { inbox, tasks, dir } = harness();
    const task = tasks.open(logging);
    task.context.write("z".repeat(TASK_TAIL_BYTES * 2));
    task.background(deferred().promise);
    inbox.take();

    tasks.stop("task-1", "user");

    expect(inbox.take()).toMatchObject([
      { state: "stopped", bytes: TASK_TAIL_BYTES * 2, outputPath: toPosix(`${dir}/task-1.log`) },
    ]);
  });

  test("a call that ended in the foreground leaves no file behind", () => {
    const { tasks, dir } = harness();
    const task = tasks.open(logging);
    task.context.write("all of it\n");
    task.discard();

    expect(existsSync(`${dir}/task-1.log`)).toBe(false);
  });
});

describe("recovering a session's tasks", () => {
  // What a journal holds for a task that was started by a process that is gone.
  const startedBefore = (id: string) => ({
    type: "task" as const,
    id,
    state: "started" as const,
    label: `bash(${id})`,
    toolName: "bash",
    toolCallId: `call-${id}`,
  });

  test("a task the log started and never ended, and this registry does not run, is lost", () => {
    const { inbox, tasks } = harness();

    const lost = tasks.recover([startedBefore("old")]);

    expect(lost).toEqual([{ id: "old", label: "bash(old)" }]);
    expect(inbox.wakes()).toBe(false);
    expect(inbox.take()).toEqual([{ type: "task", id: "old", state: "lost", label: "bash(old)" }]);
  });

  test("a task that ended in the log is not", () => {
    const { inbox, tasks } = harness();

    tasks.recover([
      startedBefore("done"),
      { type: "task", id: "done", state: "finished", label: "bash(done)", durationMs: 5, output: "ok" },
    ]);

    expect(inbox.take()).toEqual([]);
  });

  // A server keeps tasks across conversations: reopening one must not call them gone.
  test("a task this registry still runs, or ended before its record was written, is not", async () => {
    const { inbox, tasks } = harness();
    tasks.open(spec).background(deferred().promise);
    const quick = deferred<unknown>();
    tasks.open({ ...spec, toolCallId: "c2" }).background(quick.promise);
    quick.resolve("ok");
    await settled();
    const journal = inbox.take().filter((record) => record.type === "task" && record.state === "started");

    expect(tasks.recover(journal)).toEqual([]);
    expect(inbox.take()).toEqual([]);
  });

  test("says each loss once, however often it is asked", () => {
    const { inbox, tasks } = harness();

    tasks.recover([startedBefore("old")]);
    const again = tasks.recover([startedBefore("old")]);

    expect(again).toEqual([]);
    expect(inbox.take()).toHaveLength(1);
  });
});

describe("task_stop", () => {
  const context = {} as never;

  test("stops the task and leaves a record saying the model did it", async () => {
    const { inbox, tasks } = harness();
    tasks.open(spec).background(deferred().promise);
    inbox.take();

    const output = await taskStopTool(tasks).execute({ task_id: "task-1" }, context);

    expect(output).toEqual({ taskId: "task-1", stopped: true });
    expect(inbox.take()).toMatchObject([{ state: "stopped", by: "model" }]);
  });

  test("says so when there is no such task running", async () => {
    const { tasks } = harness();
    const failure = await taskStopTool(tasks)
      .execute({ task_id: "nope" }, context)
      .catch((error: unknown) => error);

    expect(isAgentError(failure) && failure.code).toBe("tool/unknown-task");
  });

  test("asks for nothing: it only ever stops what the agent started", () => {
    const { tasks } = harness();
    expect(taskStopTool(tasks).danger).toBe("safe");
  });
});

/** A tool that runs an agent calls models of its own, and somebody has to be billed. */
describe("what a task spent on models of its own", () => {
  const spent = { inputTokens: 120, outputTokens: 30, costMicros: 900 };

  test("is in its ending, however it ended", async () => {
    const { inbox, tasks } = harness();
    const finished = deferred<unknown>();
    const failed = deferred<unknown>();
    const done = tasks.open(spec);
    const broken = tasks.open(spec);
    const halted = tasks.open(spec);
    for (const task of [done, broken, halted]) task.context.spend(spent);
    done.background(finished.promise);
    broken.background(failed.promise);
    halted.background(deferred().promise);
    inbox.take();

    finished.resolve("ok");
    failed.reject(new Error("no"));
    tasks.stop(halted.id, "user");
    await settled();

    const ends = inbox.take();
    expect(ends.map((record) => record.type === "task" && record.state).sort()).toEqual([
      "failed",
      "finished",
      "stopped",
    ]);
    for (const record of ends) expect(record).toMatchObject({ usage: spent });
  });

  test("adds up over a task's life, and a task that spent nothing says nothing", async () => {
    const { inbox, tasks } = harness();
    const work = deferred<unknown>();
    const free = deferred<unknown>();
    const task = tasks.open(spec);
    task.context.spend(spent);
    task.background(work.promise);
    task.context.spend(spent);
    tasks.open(spec).background(free.promise);
    inbox.take();

    expect(task.spent()).toEqual({ inputTokens: 240, outputTokens: 60, costMicros: 1_800 });
    work.resolve("ok");
    free.resolve("ok");
    await settled();

    const [first, second] = inbox.take();
    expect(first).toMatchObject({ usage: { inputTokens: 240, costMicros: 1_800 } });
    expect(second).not.toHaveProperty("usage");
  });
});

/** Work that goes on in rounds, such as a sub-agent told to carry on, keeps one id. */
describe("a task that takes the id it is given", () => {
  test("is listed and recorded under that id", () => {
    const { inbox, tasks } = harness();
    tasks.open({ ...spec, id: "agent-7" }).background(deferred().promise);

    expect(inbox.take()).toMatchObject([{ id: "agent-7", state: "started" }]);
    expect(tasks.list().map((entry) => entry.id)).toEqual(["agent-7"]);
  });

  test("a later round under the same id replaces the ended one in the list", async () => {
    const { tasks } = harness();
    const first = deferred<unknown>();
    tasks.open({ ...spec, id: "agent-7" }).background(first.promise);
    first.resolve("round one");
    await settled();

    tasks.open({ ...spec, id: "agent-7" }).background(deferred().promise);

    expect(tasks.list().map((entry) => [entry.id, entry.status])).toEqual([["agent-7", "running"]]);
  });

  test("an id that is still running cannot be opened twice", () => {
    const { tasks } = harness();
    tasks.open({ ...spec, id: "agent-7" }).background(deferred().promise);

    let failure: unknown;
    try {
      tasks.open({ ...spec, id: "agent-7" });
    } catch (error) {
      failure = error;
    }

    expect(isAgentError(failure) && failure.code).toBe("tool/task-running");
  });
});

/** What a sub-agent starts is its own: logged in a folder of ours, announced to its inbox. */
describe("a registry for the tasks of one task", () => {
  test("announces to the inbox it was given, never to its parent's", async () => {
    const { inbox, tasks } = harness();
    const theirs = createInbox();
    const child = tasks.child("agent-7", theirs);
    const work = deferred<unknown>();
    child.open(spec).background(work.promise);
    work.resolve("done");
    await settled();

    expect(theirs.take().map((record) => record.type === "task" && record.state)).toEqual([
      "started",
      "finished",
    ]);
    expect(inbox.take()).toEqual([]);
  });

  test("keeps its logs in a folder of its parent's, where the model may already read", () => {
    const { tasks, dir } = harness();
    const child = tasks.child("agent-7", createInbox());
    const task = child.open({ ...spec, log: true });
    task.background(deferred().promise);

    expect(task.outputPath?.startsWith(`${toPosix(dir)}/agent-7/`)).toBe(true);
  });

  test("its tasks are on the parent's list, marked with whose they are", () => {
    const { tasks } = harness();
    tasks.child("agent-7", createInbox()).open(spec).background(deferred().promise);

    expect(tasks.list()).toMatchObject([{ status: "running", owner: "agent-7" }]);
  });

  test("the parent's watchers hear of a change in it", () => {
    const { tasks } = harness();
    let changes = 0;
    tasks.subscribe(() => {
      changes += 1;
    });

    tasks.child("agent-7", createInbox()).open(spec).background(deferred().promise);

    expect(changes).toBe(1);
  });

  test("one of its tasks can be stopped through the parent, by its own id", () => {
    const { tasks } = harness();
    const theirs = createInbox();
    const child = tasks.child("agent-7", theirs);
    const task = child.open(spec);
    task.background(deferred().promise);
    theirs.take();

    expect(tasks.stop(task.id, "user")).toBe(true);
    expect(theirs.take()).toMatchObject([{ id: task.id, state: "stopped", by: "user" }]);
  });

  test("stopping the task it belongs to stops everything in it, on the same account", () => {
    const { inbox, tasks } = harness();
    const theirs = createInbox();
    tasks.open({ ...spec, id: "agent-7" }).background(deferred().promise);
    tasks.child("agent-7", theirs).open(spec).background(deferred().promise);
    inbox.take();
    theirs.take();

    expect(tasks.stop("agent-7", "model")).toBe(true);

    expect(inbox.take()).toMatchObject([{ id: "agent-7", state: "stopped", by: "model" }]);
    expect(theirs.take()).toMatchObject([{ state: "stopped", by: "model" }]);
  });

  test("and so does stopping it while it is between rounds", () => {
    const { tasks } = harness();
    const theirs = createInbox();
    tasks.child("agent-7", theirs).open(spec).background(deferred().promise);
    theirs.take();

    expect(tasks.stop("agent-7", "user")).toBe(true);
    expect(theirs.take()).toMatchObject([{ state: "stopped", by: "user" }]);
  });

  test("closing the parent stops it too", () => {
    const { tasks } = harness();
    const theirs = createInbox();
    tasks.child("agent-7", theirs).open(spec).background(deferred().promise);
    theirs.take();

    tasks.close();

    expect(theirs.take()).toMatchObject([{ state: "stopped", by: "host" }]);
  });

  test("asked for twice, it is the same registry, so two inboxes cannot split its tasks", () => {
    const { tasks } = harness();
    const theirs = createInbox();
    const child = tasks.child("agent-7", theirs);

    expect(tasks.child("agent-7", theirs)).toBe(child);

    let failure: unknown;
    try {
      tasks.child("agent-7", createInbox());
    } catch (error) {
      failure = error;
    }
    expect(isAgentError(failure) && failure.code).toBe("config/invalid");
  });
});

describe("waiting for news", () => {
  const forever = 60_000;
  const never = new AbortController().signal;

  test("ends when a task ends", async () => {
    const { tasks } = harness();
    const work = deferred<unknown>();
    tasks.open(spec).background(work.promise);

    const waiting = tasks.wait({ timeoutMs: forever, signal: never });
    work.resolve("done");

    expect(await waiting).toBe("news");
  });

  test("ends at once when the news is already waiting", async () => {
    const { tasks } = harness();
    const work = deferred<unknown>();
    tasks.open(spec).background(work.promise);
    work.resolve("done");
    await settled();

    expect(await tasks.wait({ timeoutMs: forever, signal: never })).toBe("news");
  });

  // Whoever typed is owed an answer before any task is.
  test("ends when the user writes", async () => {
    const { inbox, tasks } = harness();
    tasks.open(spec).background(deferred().promise);

    const waiting = tasks.wait({ timeoutMs: forever, signal: never });
    inbox.send("stop waiting");

    expect(await waiting).toBe("news");
  });

  test("with nothing running there is nothing to wait for", async () => {
    const { tasks } = harness();
    expect(await tasks.wait({ timeoutMs: forever, signal: never })).toBe("idle");
  });

  // A stop by the user wakes nobody, so without this the wait would sit out its whole time.
  test("ends when the last running task is stopped", async () => {
    const { tasks } = harness();
    const task = tasks.open(spec);
    task.background(deferred().promise);

    const waiting = tasks.wait({ timeoutMs: forever, signal: never });
    tasks.stop(task.id, "user");

    expect(await waiting).toBe("idle");
  });

  test("a task that has only started is not news", async () => {
    const { tasks } = harness();
    tasks.open(spec).background(deferred().promise);

    expect(await tasks.wait({ timeoutMs: 5, signal: never })).toBe("timeout");
  });

  test("ends when the turn is cancelled, and leaves no listener behind", async () => {
    const { inbox, tasks } = harness();
    tasks.open(spec).background(deferred().promise);
    const cancel = new AbortController();

    const waiting = tasks.wait({ timeoutMs: forever, signal: cancel.signal });
    cancel.abort();

    expect(await waiting).toBe("cancelled");
    // A second answer would mean the wait was still listening.
    inbox.send("later");
    expect(await waiting).toBe("cancelled");
  });

  test("the tasks of a task do not count: their news goes elsewhere", async () => {
    const { tasks } = harness();
    tasks.child("agent-7", createInbox()).open(spec).background(deferred().promise);

    expect(await tasks.wait({ timeoutMs: forever, signal: never })).toBe("idle");
  });
});

describe("task_wait in words", () => {
  function described() {
    const { tasks } = harness();
    const tool = taskWaitTool(tasks);
    return { tasks, tool, words: describeTools([{ name: TASK_WAIT_NAME, tool }]) };
  }

  // An empty description reads as none, and the screen shows `task_wait({})`.
  test("a wait without a limit says what it waits for", () => {
    expect(described().words.call(TASK_WAIT_NAME, {})).toBe("until something arrives");
  });

  test("a wait with a limit says how long, in words", () => {
    expect(described().words.call(TASK_WAIT_NAME, { timeout_ms: 120_000 })).toBe("up to 2m 00s");
  });

  test("each way a wait ends is one line, not the object the model reads", async () => {
    const { tasks, tool, words } = described();
    const context = toolContext({ cwd: "/workspace" });

    const idle = await tool.execute({}, context);
    expect(words.result(TASK_WAIT_NAME, idle)).toBe("nothing was running");

    const work = deferred<unknown>();
    tasks.open(spec).background(work.promise);
    const waiting = tool.execute({}, context);
    work.resolve("done");
    expect(words.result(TASK_WAIT_NAME, await waiting)).toBe("something arrived");

    // The floor is 10 s, too long for a test; the shape is the one execute returns.
    expect(words.result(TASK_WAIT_NAME, { status: "timeout", notice: "Nothing arrived in 120 s." })).toBe(
      "nothing arrived in time",
    );
  });
});
