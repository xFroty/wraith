import { describe, expect, test } from "bun:test";
import { collect, eventsOfType } from "@wraith-ai/testing";
import { drainAll, planGroups, type GroupHooks } from "../../src/agent/tool-groups";
import type { ToolCall, ToolOutcome, ToolRunner } from "../../src/agent/tools";
import type { AgentEvent, AgentEventPayload } from "../../src/events/types";

// L1 — §5.4.2 scheduling. Concurrency is asserted as a deadlock: a sequential loop hangs,
// whereas a timer-based overlap count would pass on a fast machine either way.

const call = (toolCallId: string, toolName = "read_file"): ToolCall => ({
  toolCallId,
  toolName,
  input: {},
});

const done = (target: ToolCall, output: unknown = "ok"): ToolOutcome => ({
  toolCallId: target.toolCallId,
  toolName: target.toolName,
  output,
});

const stamp = (payload: AgentEventPayload): AgentEvent =>
  ({ runId: "run-1", parentRunId: null, ts: 0, ...payload }) as AgentEvent;

/** A runner that runs whatever `parallel` names side by side, and nothing else. */
function runnerFor(parallel: readonly string[]): ToolRunner {
  return {
    modelTools: {},
    execute: async (target) => done(target),
    preflight: (target) => (parallel.includes(target.toolName) ? "parallel" : "serial"),
  };
}

function hooks(over: Partial<GroupHooks> = {}): GroupHooks {
  return {
    start: async (target) => done(target),
    event: stamp,
    note: () => undefined,
    signal: new AbortController().signal,
    ...over,
  };
}

/** A promise with its resolver outside, for calls that finish on the test's word. */
function gate(): { opened: Promise<void>; open: () => void } {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

const ids = (groups: ToolCall[][]): string[][] =>
  groups.map((group) => group.map((member) => member.toolCallId));

describe("planning groups", () => {
  test("consecutive calls that may run together share a group; any other stands alone", () => {
    const calls = [
      call("r1"),
      call("r2"),
      call("w1", "write_file"),
      call("r3"),
      call("r4"),
      call("b1", "bash"),
      call("b2", "bash"),
    ];

    expect(ids(planGroups(calls, runnerFor(["read_file"])))).toEqual([
      ["r1", "r2"],
      ["w1"],
      ["r3", "r4"],
      ["b1"],
      ["b2"],
    ]);
  });

  test("a runner without preflight gets the loop it was written against", () => {
    const runner: ToolRunner = { modelTools: {}, execute: async (target) => done(target) };
    expect(ids(planGroups([call("a"), call("b")], runner))).toEqual([["a"], ["b"]]);
  });

  test("a preflight that throws, or says anything but parallel, means alone", () => {
    const throwing: ToolRunner = {
      ...runnerFor([]),
      preflight: () => {
        throw new Error("broken");
      },
    };
    const confused: ToolRunner = {
      ...runnerFor([]),
      preflight: () => "sometimes" as never,
    };

    expect(ids(planGroups([call("a"), call("b")], throwing))).toEqual([["a"], ["b"]]);
    expect(ids(planGroups([call("a"), call("b")], confused))).toEqual([["a"], ["b"]]);
  });
});

describe("draining a group", () => {
  test("runs its calls side by side", async () => {
    // Each call finishes only once the other has started. One at a time, the
    // first waits forever for a second that is never started.
    const started = new Set<string>();
    const both = gate();

    const { result } = await collect(
      drainAll([call("a"), call("b")], hooks({
        start: async (target) => {
          started.add(target.toolCallId);
          if (started.size === 2) both.open();
          await both.opened;
          return done(target);
        },
      })),
    );

    expect(result.map((outcome) => outcome.toolCallId)).toEqual(["a", "b"]);
  });

  test("returns outcomes in the order the model asked, whatever order they finished in", async () => {
    const second = gate();

    const { events, result } = await collect(
      drainAll([call("slow"), call("fast")], hooks({
        start: async (target) => {
          if (target.toolCallId === "slow") await second.opened;
          else second.open();
          return done(target, target.toolCallId);
        },
      })),
    );

    // The stream says when each one finished …
    expect(eventsOfType(events, "tool-result").map((event) => event.toolCallId)).toEqual([
      "fast",
      "slow",
    ]);
    // … and what goes to the model and the log says what was asked, in order.
    expect(result.map((outcome) => outcome.output)).toEqual(["slow", "fast"]);
  });

  test("announces each call before anything it publishes, and settles it after", async () => {
    const { types } = await collect(
      drainAll([call("a")], hooks({
        start: async (target, emit) => {
          emit({
            type: "tool-approval-resolved",
            approvalId: "x",
            decision: "approved",
            decidedBy: "user",
          });
          return done(target);
        },
      })),
    );

    expect(types).toEqual(["tool-start", "tool-approval-resolved", "tool-result"]);
  });

  test("never lets a call's result overtake what it published", async () => {
    const release = gate();

    const collecting = collect(
      drainAll([call("a"), call("b")], hooks({
        start: async (target, emit) => {
          await release.opened;
          emit({
            type: "tool-approval-resolved",
            approvalId: target.toolCallId,
            decision: "approved",
            decidedBy: "user",
          });
          return done(target);
        },
      })),
    );
    // Both publish and settle in the same tick, which is where a result could
    // slip ahead of the other call's event.
    release.open();
    const { events } = await collecting;

    for (const id of ["a", "b"]) {
      const published = events.findIndex(
        (event) => event.type === "tool-approval-resolved" && event.approvalId === id,
      );
      const answered = events.findIndex(
        (event) => event.type === "tool-result" && event.toolCallId === id,
      );
      expect(published).toBeGreaterThanOrEqual(0);
      expect(published).toBeLessThan(answered);
    }
  });

  test("tells note which call a payload came from", async () => {
    const noted: string[] = [];
    const release = gate();

    await collect(
      drainAll([call("a"), call("b")], hooks({
        start: async (target, emit) => {
          // Both publish while both are running: an index-less queue could not
          // tell whose approval this was.
          if (target.toolCallId === "b") release.open();
          await release.opened;
          emit({
            type: "tool-approval-resolved",
            approvalId: `for-${target.toolCallId}`,
            decision: "approved",
            decidedBy: "user",
          });
          return done(target);
        },
        note: (target, payload) => {
          if (payload.type === "tool-approval-resolved") {
            noted.push(`${target.toolCallId}:${payload.approvalId}`);
          }
        },
      })),
    );

    expect(noted.sort()).toEqual(["a:for-a", "b:for-b"]);
  });

  test("keeps at most the limit running at once", async () => {
    let running = 0;
    let most = 0;

    await collect(
      drainAll([call("a"), call("b"), call("c"), call("d"), call("e")], hooks({
        limit: 2,
        start: async (target) => {
          running += 1;
          most = Math.max(most, running);
          await Promise.resolve();
          running -= 1;
          return done(target);
        },
      })),
    );

    expect(most).toBe(2);
  });

  test("hands back a runner's events that arrive only with the outcome", async () => {
    const { types } = await collect(
      drainAll([call("a")], hooks({
        start: async (target) => ({
          ...done(target),
          events: [
            { type: "tool-approval-resolved", approvalId: "x", decision: "approved", decidedBy: "user" },
          ],
        }),
      })),
    );

    expect(types).toEqual(["tool-start", "tool-approval-resolved", "tool-result"]);
  });
});

describe("a cancelled group", () => {
  test("starts nothing once the run is cancelled, and still answers every call", async () => {
    const controller = new AbortController();
    const started: string[] = [];

    const { events, result } = await collect(
      drainAll([call("a"), call("b"), call("c")], hooks({
        limit: 1,
        signal: controller.signal,
        start: async (target) => {
          started.push(target.toolCallId);
          controller.abort();
          return done(target);
        },
      })),
    );

    expect(started).toEqual(["a"]);
    // Every tool_use needs its tool_result, or a resumed session is refused.
    expect(result.map((outcome) => outcome.error?.code)).toEqual([
      undefined,
      "run/aborted",
      "run/aborted",
    ]);
    // Never started, so never announced as started.
    expect(eventsOfType(events, "tool-start").map((event) => event.toolCallId)).toEqual(["a"]);
  });
});

describe("a runner that breaks the port", () => {
  test("throws after whatever was running has finished, and starts nothing new", async () => {
    const started: string[] = [];
    const finished: string[] = [];
    const slow = gate();

    const attempt = collect(
      drainAll([call("a"), call("b"), call("c")], hooks({
        limit: 2,
        start: async (target) => {
          started.push(target.toolCallId);
          if (target.toolCallId === "a") throw new Error("runner bug");
          await slow.opened;
          finished.push(target.toolCallId);
          return done(target);
        },
      })),
    );
    slow.open();

    await expect(attempt).rejects.toThrow("runner bug");
    expect(started).toEqual(["a", "b"]);
    expect(finished).toEqual(["b"]);
  });

  test("a throw before any promise exists is the same failure, not a crash of the loop", async () => {
    const attempt = collect(
      drainAll([call("a")], hooks({
        start: () => {
          throw new Error("threw synchronously");
        },
      })),
    );

    await expect(attempt).rejects.toThrow("threw synchronously");
  });
});
