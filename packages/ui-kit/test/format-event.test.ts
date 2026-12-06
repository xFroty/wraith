import { describe, expect, test } from "bun:test";
import { hostMessage, instructionsMessage, onDemandNotice, type AgentEvent } from "@wraith-ai/core";
import { formatEvent, formatFinish, oneLine, usageLine } from "../src/format-event";
import { ansiTheme, plainTheme } from "../src/theme";

/**
 * L1 — the formatters, on the plain theme so the assertions read as text.
 *
 * Whatever this produces is what both front ends show, so a change here is a
 * change to the product's voice in two places at once.
 */

const base = { runId: "run-1", parentRunId: null, ts: 0 };
const event = (payload: Record<string, unknown>): AgentEvent =>
  ({ ...base, ...payload }) as AgentEvent;

const format = (payload: Record<string, unknown>, options = {}) =>
  formatEvent(event(payload), plainTheme, options);

describe("streamed text", () => {
  test("comes back inline, so fragments join into a sentence", () => {
    expect(format({ type: "text-delta", text: "hel" })).toEqual({ inline: "hel" });
    expect(format({ type: "text-delta", text: "lo" })).toEqual({ inline: "lo" });
  });

  test("reasoning is hidden unless asked for", () => {
    expect(format({ type: "reasoning-delta", text: "hmm" })).toEqual({});
    expect(format({ type: "reasoning-delta", text: "hmm" }, { reasoning: true })).toEqual({
      inline: "hmm",
    });
  });
});

/**
 * Everything about a tool belongs to `createToolStream` (see
 * `tool-stream.test.ts`), and this formatter has to stay silent about them.
 *
 * Not a detail of where the code lives: getting a call and its result into the
 * right order needs memory of what is still in flight, which nothing stateless
 * can have. A second road here would render the old, wrong order for any host
 * that forgot to use the stream, and nothing would say so.
 */
describe("tool activity", () => {
  const events = [
    { type: "tool-call", toolCallId: "c1", toolName: "grep", input: { pattern: "TODO" } },
    {
      type: "tool-approval-request",
      approvalId: "a1",
      toolCallId: "c1",
      toolName: "bash",
      input: {},
      danger: "exec",
      summary: "bash rm -rf build",
    },
    { type: "tool-approval-resolved", approvalId: "a1", decision: "approved", decidedBy: "user" },
    { type: "tool-result", toolCallId: "c1", toolName: "grep", output: [1, 2, 3] },
    {
      type: "tool-error",
      toolCallId: "c1",
      toolName: "read_file",
      error: { code: "tool/not-found", message: "no such tool", details: {} },
    },
  ];

  test("renders nothing here, whatever the options", () => {
    for (const payload of events) {
      expect(format(payload)).toEqual({});
      expect(format(payload, { verbose: true, tools: { call: () => "x", result: () => "y" } })).toEqual(
        {},
      );
    }
  });
});

describe("what is shown regardless of verbosity", () => {
  /**
   * Half the conversation disappearing looks exactly like a bug unless the
   * reader is told it was deliberate.
   */
  test("compaction is always announced", () => {
    const rendered = format({
      type: "compaction",
      summary: "…",
      droppedMessages: 12,
      tokensBefore: 90_000,
      tokensAfter: 12_000,
    });
    expect(rendered.lines?.[0]).toContain("compacted 12 messages");
    expect(rendered.lines).toHaveLength(1);
  });

  test("a summary the run's model wrote says why under the line", () => {
    const rendered = format({
      type: "compaction",
      summary: "…",
      droppedMessages: 12,
      tokensBefore: 90_000,
      tokensAfter: 12_000,
      fellBack: "the transcript needs about 90000 tokens and vendor:small holds 32000, so the run's model summarised it",
    });
    expect(rendered.lines?.[1]).toContain("so the run's model summarised it");
  });

  test("a failed summary is said once, and a cancelled one leaves it to the run's error", () => {
    const failed = (code: string) =>
      format({ type: "compaction-failed", error: { code, message: "503 Service Unavailable", details: {} } });

    expect(failed("unknown").lines?.[0]).toContain("compaction failed, continuing without it");
    expect(failed("unknown").lines?.[0]).toContain("503 Service Unavailable");
    expect(failed("run/aborted")).toEqual({});
  });

  test("the wait for a summary is the host's to draw", () => {
    expect(format({ type: "compaction-start" })).toEqual({});
  });

  test("steps and usage are not, until --verbose", () => {
    expect(format({ type: "step-start", step: 0 })).toEqual({});
    expect(format({ type: "step-start", step: 0 }, { verbose: true }).lines).toEqual(["— step 1"]);
  });
});

describe("results and endings", () => {
  test("the run ends with a blank line and the reason", () => {
    const rendered = format({
      type: "run-finish",
      reason: "stop",
      usage: { inputTokens: 3 },
      text: "…",
    });
    expect(rendered.lines?.[0]).toBe("");
    expect(rendered.lines?.[1]).toContain("stop");
  });

  test("the reason is followed by how long the run took", () => {
    const rendered = format({ type: "run-finish", reason: "stop", usage: {}, text: "", durationMs: 83_000 });
    expect(rendered.lines?.[1]).toBe("stop  1m 23s  no usage reported");
  });

  test("a run whose length was never recorded says none, rather than zero", () => {
    expect(formatFinish("stop", {}, plainTheme)[1]).toBe("stop  no usage reported");
  });

  test("a run error is rendered like any other failure", () => {
    const rendered = format({
      type: "error",
      error: { code: "run/aborted", message: "The run was cancelled.", details: {} },
    });
    expect(rendered.lines?.[0]).toContain("run/aborted");
  });

  /** The core's message names no command; the host's advice follows it on the same line. */
  test("an error carries the host's advice when it has some", () => {
    const failed = {
      type: "error",
      error: { code: "config/not-signed-in", message: "Not signed in.", details: { provider: "p" } },
    };
    const hint = (error: { details: Record<string, unknown> }) =>
      `Run "app login ${String(error.details["provider"])}".`;

    expect(format(failed, { hint }).lines).toEqual([
      'config/not-signed-in: Not signed in. Run "app login p".',
    ]);
    expect(format(failed, { hint: () => undefined }).lines).toEqual([
      "config/not-signed-in: Not signed in.",
    ]);
  });

  test("verbose adds the model and the per-step usage", () => {
    const start = format(
      { type: "run-start", sessionId: "s1", model: "m", provider: "p" },
      { verbose: true },
    );
    expect(start.lines?.[0]).toContain("p/m");
    expect(start.lines?.[0]).toContain("s1");

    const finish = format(
      { type: "step-finish", step: 0, usage: { inputTokens: 5 } },
      { verbose: true },
    );
    expect(finish.lines?.[0]).toContain("5 in");
  });

  test("without verbose, run-start says nothing at all", () => {
    expect(format({ type: "run-start", sessionId: "s1", model: "m", provider: "p" })).toEqual({});
  });
});

test("an unknown event type renders nothing rather than breaking", () => {
  expect(format({ type: "something-invented-later" })).toEqual({});
});

describe("what entered from outside", () => {
  test("a line typed mid-run is drawn like the prompt it becomes", () => {
    const record = { type: "message", message: { role: "user", content: "skip the e2e tests" } };

    expect(format({ type: "delivery", record })).toEqual({ lines: ["user", "skip the e2e tests"] });
  });

  test("the list of tools on demand is one line a person reads, by server", () => {
    const message = hostMessage(onDemandNotice(["mcp__db__query", "mcp__docs__read", "mcp__docs__search"]));

    expect(format({ type: "delivery", record: { type: "message", message } })).toEqual({
      lines: ["tools on demand: mcp__db (1), mcp__docs (2)"],
    });
    expect(format({ type: "delivery", record: { type: "message", message: hostMessage(onDemandNotice([])) } })).toEqual({
      lines: ["tools on demand: none reachable now"],
    });
  });

  test("instruction files are one line naming them, never their text", () => {
    const text = '<file path="/work/AGENTS.md">\nUse bun.\n</file>';
    expect(format({ type: "delivery", record: { type: "message", message: instructionsMessage(text, false) } })).toEqual({
      lines: ["instructions: /work/AGENTS.md"],
    });
  });

  test("a task ending is one line, and a task starting is none", () => {
    const task = { type: "task", id: "k3f9qa", label: "bash(bun test)" };

    expect(
      format({ type: "delivery", record: { ...task, state: "finished", durationMs: 2_000, output: {} } }),
    ).toEqual({ lines: ["task k3f9qa finished · bash(bun test) · 2s"] });
    expect(
      format({
        type: "delivery",
        record: { ...task, state: "started", toolName: "bash", toolCallId: "c1" },
      }),
    ).toEqual({});
  });
});

describe("usageLine", () => {
  test("prints a zero cache read, because that is the only sign caching failed", () => {
    expect(usageLine({ inputTokens: 10, outputTokens: 2, cacheReadTokens: 0 })).toBe(
      "10 in, 2 out, 0 cached",
    );
  });

  test("says so when a provider reported nothing", () => {
    expect(usageLine({})).toBe("no usage reported");
  });
});

describe("oneLine", () => {
  test("flattens whitespace and truncates with an ellipsis", () => {
    expect(oneLine({ a: 1 })).toBe('{"a":1}');
    expect(oneLine("a\n  b")).toBe("a b");
    expect(oneLine("x".repeat(100))).toHaveLength(72);
  });

  test("survives input JSON cannot represent", () => {
    expect(oneLine(undefined)).toBe("");
    expect(oneLine(() => undefined)).toBe("");
  });
});

test("the ansi theme wraps text and leaves empty strings alone", () => {
  expect(ansiTheme.danger("boom")).toContain("boom");
  expect(ansiTheme.danger("boom")).not.toBe("boom");
  expect(ansiTheme.danger("")).toBe("");
});
