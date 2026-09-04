import { describe, expect, test } from "bun:test";
import type { AgentEvent } from "@wraith-ai/core";
import { formatEvent, oneLine, usageLine } from "../src/format-event";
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

describe("tool activity", () => {
  /**
   * What the tools say about themselves, as a host supplies it. A real one
   * comes from the registry (§8.1); this is the same shape by hand, so the test
   * says what the formatter does with it rather than what the tools contain.
   */
  const describer = {
    call: (name: string, input: unknown) =>
      name === "grep" ? String((input as { pattern: string }).pattern) : undefined,
    result: (name: string) => (name === "grep" ? "12 matches" : undefined),
  };

  test("a call reads as a call, not as its arguments", () => {
    const rendered = format(
      { type: "tool-call", toolCallId: "c1", toolName: "grep", input: { pattern: "TODO" } },
      { tools: describer },
    );
    expect(rendered.lines).toEqual(["grep(TODO)"]);
  });

  test("a tool nobody can describe still shows its arguments", () => {
    const rendered = format(
      {
        type: "tool-call",
        toolCallId: "c1",
        toolName: "mcp__x__thing",
        input: { path: "src/a.ts" },
      },
      { tools: describer },
    );
    // Raw JSON is the honest answer for a call this process cannot identify —
    // and the fallback is deliberate, not a gap left over from before.
    expect(rendered.lines).toEqual(['mcp__x__thing({"path":"src/a.ts"})']);
  });

  test("without a describer nothing breaks, it just reads worse", () => {
    const rendered = format({
      type: "tool-call",
      toolCallId: "c1",
      toolName: "read_file",
      input: { path: "src/a.ts" },
    });
    expect(rendered.lines).toEqual(['read_file({"path":"src/a.ts"})']);
  });

  test("only the arguments are shortened — the name is what a reader scans", () => {
    const long = "x".repeat(200);
    const rendered = format(
      { type: "tool-call", toolCallId: "c1", toolName: "grep", input: { pattern: long } },
      { tools: describer },
    );
    const line = rendered.lines?.[0] ?? "";
    expect(line.startsWith("grep(")).toBe(true);
    expect(line.endsWith("…)")).toBe(true);
    expect(line.length).toBeLessThan(90);
  });

  test("a described result replaces the raw output", () => {
    const rendered = format(
      {
        type: "tool-result",
        toolCallId: "c1",
        toolName: "grep",
        output: { matches: [1, 2], matchCount: 12 },
      },
      { tools: describer },
    );
    expect(rendered.lines).toEqual(["  12 matches"]);
  });

  test("an approval records who decided and why", () => {
    const rendered = format({
      type: "tool-approval-resolved",
      approvalId: "a1",
      decision: "denied",
      decidedBy: "unattended",
      reason: "no approval handler was installed",
    });
    expect(rendered.lines?.[0]).toContain("denied");
    expect(rendered.lines?.[0]).toContain("unattended");
    expect(rendered.lines?.[0]).toContain("no approval handler");
  });

  /**
   * A live prompt already showed the question and took the answer; rendering
   * the events too printed both a second time, which is what made a real
   * session read as if the agent were asking twice.
   */
  describe("when a prompt is showing approvals already", () => {
    const prompted = { approvalsPromptedElsewhere: true };

    test("the request and the user's own answer are not repeated", () => {
      expect(
        format(
          {
            type: "tool-approval-request",
            approvalId: "a1",
            toolCallId: "c1",
            toolName: "bash",
            input: {},
            danger: "exec",
            summary: "bash ls",
          },
          prompted,
        ),
      ).toEqual({});

      expect(
        format(
          { type: "tool-approval-resolved", approvalId: "a1", decision: "approved", decidedBy: "user" },
          prompted,
        ),
      ).toEqual({});
    });

    test("but a decision nobody watched happen is still shown", () => {
      const rendered = format(
        {
          type: "tool-approval-resolved",
          approvalId: "a1",
          decision: "denied",
          decidedBy: "unattended",
          reason: "no approval handler was installed",
        },
        prompted,
      );
      expect(rendered.lines?.[0]).toContain("denied");
    });
  });

  test("a plain user approval does not spell out who it was", () => {
    const rendered = format({
      type: "tool-approval-resolved",
      approvalId: "a1",
      decision: "approved",
      decidedBy: "user",
    });
    expect(rendered.lines).toEqual(["  approved"]);
  });
});

describe("what is shown regardless of verbosity", () => {
  /**
   * Half the conversation disappearing looks exactly like a bug unless the
   * reader is told it was deliberate (§5.1).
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
  });

  test("steps and usage are not, until --verbose", () => {
    expect(format({ type: "step-start", step: 0 })).toEqual({});
    expect(format({ type: "step-start", step: 0 }, { verbose: true }).lines).toEqual(["— step 1"]);
  });
});

describe("results and endings", () => {
  test("an approval request leads with the summary and the danger level", () => {
    const rendered = format({
      type: "tool-approval-request",
      approvalId: "a1",
      toolCallId: "c1",
      toolName: "bash",
      input: { command: "rm -rf build" },
      danger: "exec",
      summary: "bash rm -rf build",
    });
    expect(rendered.lines?.[0]).toContain("bash rm -rf build");
    expect(rendered.lines?.[0]).toContain("exec");
  });

  /** Tool output is data; printing all of it buries the run it belongs to. */
  test("tool output is summarized, not dumped", () => {
    const list = format({
      type: "tool-result",
      toolCallId: "c1",
      toolName: "glob",
      output: [1, 2, 3],
    });
    expect(list.lines).toEqual(["  3 items"]);

    const nothing = format({
      type: "tool-result",
      toolCallId: "c1",
      toolName: "write_file",
      output: null,
    });
    expect(nothing.lines).toEqual(["  (no output)"]);

    const scalar = format({ type: "tool-result", toolCallId: "c1", toolName: "x", output: 42 });
    expect(scalar.lines).toEqual(["  42"]);

    const empty = format({ type: "tool-result", toolCallId: "c1", toolName: "x", output: {} });
    expect(empty.lines).toEqual(["  {}"]);
  });

  test("a failing tool shows its code, because the code is what a UI branches on", () => {
    const rendered = format({
      type: "tool-error",
      toolCallId: "c1",
      toolName: "read_file",
      error: { code: "tool/not-found", message: "no such tool", details: {} },
    });
    expect(rendered.lines?.[0]).toContain("tool/not-found");
  });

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

  test("a run error is rendered like any other failure", () => {
    const rendered = format({
      type: "error",
      error: { code: "run/aborted", message: "The run was cancelled.", details: {} },
    });
    expect(rendered.lines?.[0]).toContain("run/aborted");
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
