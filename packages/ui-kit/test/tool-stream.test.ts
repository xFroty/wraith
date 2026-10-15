import { describe, expect, test } from "bun:test";
import type { AgentEvent } from "@wraith-ai/core";
import { underCall } from "../src/format-event";
import { formatMessage } from "../src/format-session";
import { plainTheme } from "../src/theme";
import { createToolStream, pairToolResults, type ToolStreamOptions } from "../src/tool-stream";

/**
 * L1 — pairing calls with results, on the plain theme so assertions read as
 * text.
 *
 * The rule under test is order, not wording: whatever a host appends in the
 * sequence these updates arrive in has to read as `call, result, call, result`,
 * whatever order the events themselves came in.
 */

const base = { runId: "run-1", parentRunId: null, ts: 0 };
const event = (payload: Record<string, unknown>): AgentEvent =>
  ({ ...base, ...payload }) as AgentEvent;

const call = (toolCallId: string, toolName: string, input: unknown = {}): AgentEvent =>
  event({ type: "tool-call", toolCallId, toolName, input });

const result = (toolCallId: string, toolName: string, output: unknown): AgentEvent =>
  event({ type: "tool-result", toolCallId, toolName, output });

const started = (toolCallId: string, toolName: string): AgentEvent =>
  event({ type: "tool-start", toolCallId, toolName });

/**
 * What the tools say about themselves, as a host supplies it. A real one comes
 * from the registry; this is the same shape by hand.
 */
const describer = {
  call: (name: string, input: unknown) =>
    name === "grep" ? String((input as { pattern: string }).pattern) : undefined,
  result: (name: string) => (name === "grep" ? "12 matches" : undefined),
};

const stream = (options: Partial<ToolStreamOptions> = {}) =>
  createToolStream({ theme: plainTheme, ...options });

/** Everything a host would have appended, in the order it would have appended it. */
function transcript(tools: ReturnType<typeof stream>, events: readonly AgentEvent[]): string[] {
  return events.flatMap((next) => [...tools.push(next).committed]);
}

describe("a single call", () => {
  test("is shown the moment it is announced, not when it answers", () => {
    const tools = stream({ tools: describer });
    const update = tools.push(call("c1", "grep", { pattern: "TODO" }));

    // Nothing can be printed before the head of the queue, so it never waits.
    expect(update.committed).toEqual(["grep(TODO)"]);
    expect(update.open).toEqual([]);
  });

  test("keeps its result underneath it", () => {
    const tools = stream({ tools: describer });
    expect(
      transcript(tools, [
        call("c1", "grep", { pattern: "TODO" }),
        result("c1", "grep", { matchCount: 12 }),
      ]),
    ).toEqual(["grep(TODO)", "  ⎿ 12 matches"]);
  });

  /**
   * One drawing for both roads: the live stream and a conversation replayed
   * from its log must put the same lines under a write.
   */
  test("a write shows what it changed under its result, exactly as a replay does", () => {
    const change = { path: "a.txt", startLine: 12, before: "x\nold\ny", after: "x\nnew\ny" };
    const live = transcript(stream(), [
      call("c1", "edit_file", { path: "a.txt" }),
      event({ type: "tool-result", toolCallId: "c1", toolName: "edit_file", output: "ok", change }),
    ]);

    // The diff lines up behind the line that hangs from the call.
    expect(live).toContain("  ⎿ ok");
    expect(live).toContain("      12   x");
    expect(live).toContain("      13 - old");
    expect(live).toContain("      13 + new");

    const replayed = formatMessage(
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "c1", toolName: "edit_file", input: { path: "a.txt" } },
          {
            type: "tool-result",
            toolCallId: "c1",
            toolName: "edit_file",
            output: { type: "text", value: "ok" },
          },
        ],
      } as never,
      { theme: plainTheme, labels: "user", changes: new Map([["c1", change]]) },
    );
    expect(replayed).toEqual(live);
  });

  test("an error settles the call the way a result does", () => {
    const tools = stream();
    const lines = transcript(tools, [
      call("c1", "bash"),
      event({
        type: "tool-error",
        toolCallId: "c1",
        toolName: "bash",
        error: { code: "E_TOOL_FAILED", message: "exit 1" },
      }),
      call("c2", "read_file"),
    ]);

    expect(lines[1]).toContain("E_TOOL_FAILED: exit 1");
    // The next call only goes out once the failed one is out of the way.
    expect(lines[2]).toStartWith("read_file");
  });
});

describe("several calls in one step", () => {
  /**
   * The bug this module exists for: the loop announces every call of a step
   * while the model is still streaming, then runs them. Drawn as they arrive,
   * that is three questions followed by three answers.
   */
  const announced = [call("c1", "grep", { pattern: "TODO" }), call("c2", "read_file"), call("c3", "bash")];

  test("only the first is shown; the rest wait their turn", () => {
    const tools = stream({ tools: describer });
    const updates = announced.map((next) => tools.push(next));

    expect(updates[0]?.committed).toEqual(["grep(TODO)"]);
    expect(updates[1]?.committed).toEqual([]);
    expect(updates[2]?.committed).toEqual([]);
    expect(updates[2]?.open).toEqual(["read_file({}) (queued)", "bash({}) (queued)"]);
  });

  test("each result lands under its own call", () => {
    const tools = stream({ tools: describer });
    const lines = transcript(tools, [
      ...announced,
      result("c1", "grep", { matchCount: 12 }),
      result("c2", "read_file", "62 lines"),
      result("c3", "bash", "clean"),
    ]);

    expect(lines).toEqual([
      "grep(TODO)",
      "  ⎿ 12 matches",
      "read_file({})",
      "  ⎿ 62 lines",
      "bash({})",
      "  ⎿ clean",
    ]);
  });

  test("the queue empties as it drains", () => {
    const tools = stream({ tools: describer });
    for (const next of announced) tools.push(next);

    tools.push(result("c1", "grep", {}));
    expect(tools.open()).toEqual(["bash({}) (queued)"]);

    tools.push(result("c2", "read_file", "62 lines"));
    expect(tools.open()).toEqual([]);
    expect(tools.groups()).toHaveLength(1);

    tools.push(result("c3", "bash", "clean"));
    expect(tools.groups()).toEqual([]);
  });

  /**
   * Reads running side by side produce exactly this, and the answer
   * must be an order that is late rather than an order that is wrong.
   */
  test("a result that overtakes the one in front waits for it", () => {
    const tools = stream();
    const tools2 = [call("c1", "bash"), call("c2", "read_file")];
    for (const next of tools2) tools.push(next);

    expect(tools.push(result("c2", "read_file", "62 lines")).committed).toEqual([]);

    expect([...tools.push(result("c1", "bash", "clean")).committed]).toEqual([
      "  ⎿ clean",
      "read_file({})",
      "  ⎿ 62 lines",
    ]);
  });

  test("a call running beside the head is held back, but not called queued", () => {
    const tools = stream({ tools: describer });
    for (const next of announced) tools.push(next);

    tools.push(started("c1", "grep"));
    tools.push(started("c2", "read_file"));

    // Running, only printed later — unlike the one still waiting to start.
    expect(tools.open()).toEqual(["read_file({})", "bash({}) (queued)"]);
    expect(tools.groups().map((group) => group.started)).toEqual([true, true, false]);
  });
});

describe("what has no pair", () => {
  /**
   * A result the queue cannot account for is said out loud rather than dropped
   * or glued onto an unrelated call. The alternative is the asymmetry where the
   * model is told a tool failed and the screen is not.
   */
  test("a result with no call of its own is shown on its own", () => {
    const tools = stream();
    const update = tools.push(result("gone", "bash", "clean"));

    expect(update.committed).toHaveLength(1);
    expect(update.committed[0]).toContain("bash");
    expect(update.committed[0]).toContain("no matching call");
  });

  test("a call that never ran says so when the turn gives up", () => {
    const tools = stream();
    tools.push(call("c1", "bash"));
    tools.push(call("c2", "read_file"));

    const abandoned = tools.flush();
    // The first was on air and answered nothing; the second never started.
    expect(abandoned[0]).toContain("(interrupted)");
    expect(abandoned[1]).toContain("read_file");
    expect(abandoned[1]).toContain("(not run)");
    expect(tools.open()).toEqual([]);
  });

  test("a call that was running while held back was interrupted, not skipped", () => {
    const tools = stream();
    tools.push(call("c1", "grep"));
    tools.push(call("c2", "read_file"));
    tools.push(call("c3", "bash"));
    tools.push(started("c1", "grep"));
    tools.push(started("c2", "read_file"));

    const abandoned = tools.flush();
    expect(abandoned).toEqual([
      "  ⎿ (interrupted)",
      "read_file({})",
      "  ⎿ (interrupted)",
      "bash({}) (not run)",
    ]);
  });

  test("a call that answered while waiting needs no note", () => {
    const tools = stream();
    tools.push(call("c1", "bash"));
    tools.push(call("c2", "read_file"));
    tools.push(result("c2", "read_file", "62 lines"));

    const abandoned = tools.flush();
    expect(abandoned.some((line) => line.includes("(not run)"))).toBe(false);
    expect(abandoned).toContain("read_file({})");
  });

  test("a run that finishes hands back whatever is left before the finish line", () => {
    const tools = stream();
    tools.push(call("c1", "bash"));

    const update = tools.push(
      event({ type: "run-finish", reason: "aborted", usage: {}, text: "" }),
    );
    // Passed through as well, so the host still prints the finish line itself —
    // after these, which is the whole reason this is not left to cleanup.
    expect(update.passthrough).toBe(true);
    expect(update.committed[0]).toContain("(interrupted)");
  });
});

describe("approvals", () => {
  const request = event({
    type: "tool-approval-request",
    approvalId: "a1",
    toolCallId: "c2",
    toolName: "bash",
    input: {},
    danger: "exec",
    summary: "bash rm -rf .",
  });

  const denied = event({
    type: "tool-approval-resolved",
    approvalId: "a1",
    decision: "denied",
    decidedBy: "classifier",
    reason: "deletes the working tree",
  });

  test("the verdict finds its call through the approval id", () => {
    // `tool-approval-resolved` carries no `toolCallId` of its own, so the only
    // way to place it is to remember the question that was asked.
    const tools = stream();
    const lines = transcript(tools, [
      call("c1", "grep"),
      call("c2", "bash"),
      request,
      denied,
      result("c1", "grep", {}),
      result("c2", "bash", "denied by policy"),
    ]);

    // Only the first line under a call hangs from it; the rest line up behind.
    expect(lines).toEqual([
      "grep({})",
      "  ⎿ {}",
      "bash({})",
      "  ⎿ ? bash rm -rf .  (exec)",
      "    denied by classifier — deletes the working tree",
      "    denied by policy",
    ]);
  });

  test("a prompt that already asked does not have it said twice", () => {
    const tools = stream({ approvalsPromptedElsewhere: true });
    const lines = transcript(tools, [
      call("c1", "bash"),
      request,
      event({ type: "tool-approval-resolved", approvalId: "a1", decision: "approved", decidedBy: "user" }),
      result("c1", "bash", "clean"),
    ]);

    expect(lines).toEqual(["bash({})", "  ⎿ clean"]);
  });

  test("but a decision nobody watched happen is still shown", () => {
    const tools = stream({ approvalsPromptedElsewhere: true });
    const lines = transcript(tools, [call("c2", "bash"), request, denied]);

    expect(lines[1]).toContain("denied by classifier");
  });
});

describe("what a tool says about itself", () => {
  test("a tool nobody can describe still shows its arguments", () => {
    const tools = stream({ tools: describer });
    const update = tools.push(call("c1", "mcp__x__thing", { path: "src/a.ts" }));

    // Raw JSON is the honest answer for a call this process cannot identify.
    expect(update.committed).toEqual(['mcp__x__thing({"path":"src/a.ts"})']);
  });

  test("only the arguments are shortened — the name is what a reader scans", () => {
    const tools = stream({ tools: describer });
    const line = tools.push(call("c1", "grep", { pattern: "x".repeat(200) })).committed[0] ?? "";

    expect(line).toStartWith("grep(");
    expect(line).toEndWith("…)");
    expect(line.length).toBeLessThan(90);
  });

  /** Tool output is data; printing all of it buries the run it belongs to. */
  test("an undescribed result is summarised rather than printed whole", () => {
    const summarised = (output: unknown): string | undefined => {
      const tools = stream();
      tools.push(call("c1", "x"));
      return tools.push(result("c1", "x", output)).committed[0];
    };

    expect(summarised(["a", "b", "c"])).toBe("  ⎿ 3 items");
    expect(summarised(null)).toBe("  ⎿ (no output)");
    expect(summarised(42)).toBe("  ⎿ 42");
    expect(summarised({})).toBe("  ⎿ {}");
    expect(summarised("written 12 bytes")).toBe("  ⎿ written 12 bytes");
  });
});

describe("the mark under a call", () => {
  test("is the host's to choose, for a console without the glyph", () => {
    const tools = stream({ tools: describer, branch: "L" });
    expect(
      transcript(tools, [call("c1", "grep", { pattern: "TODO" }), result("c1", "grep", { matchCount: 12 })]),
    ).toEqual(["grep(TODO)", "  L 12 matches"]);
  });

  test("goes inside a colour rather than before it", () => {
    const coloured = underCall("\u001b[2m  ok\u001b[22m", true);
    expect(coloured).toBe("\u001b[2m  ⎿ ok\u001b[22m");
  });
});

describe("a conversation read back from the log", () => {
  /**
   * The same complaint by a different road: the log keeps the calls in the
   * assistant's message and the answers in the `tool` message after it, because
   * that is the shape the model's API requires. Replayed message by message,
   * that is every question followed by every answer.
   */
  const stored = [
    { role: "user", content: "do two things" },
    {
      role: "assistant",
      content: [
        { type: "tool-call", toolCallId: "c1", toolName: "grep", input: {} },
        { type: "tool-call", toolCallId: "c2", toolName: "bash", input: {} },
      ],
    },
    {
      role: "tool",
      content: [
        { type: "tool-result", toolCallId: "c1", toolName: "grep", output: "12 matches" },
        { type: "tool-result", toolCallId: "c2", toolName: "bash", output: "clean" },
      ],
    },
  ] as unknown as Parameters<typeof pairToolResults>[0];

  test("puts each answer under the call it answers", () => {
    const paired = pairToolResults(stored);

    // The tool message had nothing left of its own, so it is gone rather than
    // left as a header over nothing.
    expect(paired).toHaveLength(2);
    expect(
      (paired[1]?.content as readonly { type: string; toolCallId: string }[]).map(
        (part) => `${part.type}:${part.toolCallId}`,
      ),
    ).toEqual(["tool-call:c1", "tool-result:c1", "tool-call:c2", "tool-result:c2"]);
  });

  test("leaves an answer with no call of its own where it is", () => {
    const orphaned = [
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "c1", toolName: "grep", input: {} }] },
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "c1", toolName: "grep", output: "12" },
          { type: "tool-result", toolCallId: "gone", toolName: "bash", output: "clean" },
        ],
      },
    ] as unknown as Parameters<typeof pairToolResults>[0];

    const paired = pairToolResults(orphaned);
    expect(paired).toHaveLength(2);
    expect(paired[1]?.content).toHaveLength(1);
    expect((paired[1]?.content as readonly { toolCallId: string }[])[0]?.toolCallId).toBe("gone");
  });

  test("a conversation with no tools comes back untouched", () => {
    const plain = [
      { role: "user", content: "hello" },
      { role: "assistant", content: [{ type: "text", text: "hi" }] },
    ] as unknown as Parameters<typeof pairToolResults>[0];

    expect(pairToolResults(plain)).toEqual(plain as never);
  });
});

describe("everything else", () => {
  test("is passed back for the host to render", () => {
    const tools = stream();
    const update = tools.push(event({ type: "text-delta", text: "hello" }));

    expect(update.passthrough).toBe(true);
    expect(update.committed).toEqual([]);
  });
});
