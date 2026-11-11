import { describe, expect, test } from "bun:test";
import { hostMessage, imageFromBytes, userMessage, type SessionRecord } from "@wraith-ai/core";
import {
  costLine,
  formatApproval,
  formatCost,
  formatImage,
  formatMessage,
  formatModelIdentity,
  formatRecord,
  formatSessionRow,
  formatTask,
} from "../src/format-session";
import { usageLine } from "../src/format-event";
import { stripAnsi } from "../src/plain";
import { ansiTheme } from "../src/theme";

const ESC = String.fromCharCode(27);

/** A PNG header of the given size: all the formatter reads. */
function pngAttachment(width: number, height: number) {
  const bytes = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return imageFromBytes(bytes);
}

/**
 * L1 — the session formatters, shared by `wraith sessions` and the TUI picker.
 *
 * The money assertions carry the weight: `$0.00` where a price is unknown is
 * the failure mode this whole area exists to avoid.
 */

describe("formatCost", () => {
  test("an absent figure is a dash, never a zero", () => {
    expect(formatCost(undefined)).toBe("—");
  });

  test("a real zero is a zero", () => {
    expect(formatCost(0)).toBe("$0.00");
  });

  test("shows four decimals where a run actually lands", () => {
    expect(formatCost(4_075)).toBe("$0.0041");
    expect(formatCost(1_500_000)).toBe("$1.50");
  });

  test("does not round a real spend down to nothing", () => {
    expect(formatCost(12)).toBe("<$0.0001");
  });

  test("marks an estimate so a table column can carry the difference", () => {
    expect(formatCost(4_075, true)).toBe("~$0.0041");
  });
});

describe("costLine", () => {
  test("says where the number came from", () => {
    expect(costLine({ costMicros: 9_000, costSource: "provider" })).toContain("from the provider");
    expect(costLine({ costMicros: 9_000, costSource: "estimate" })).toContain("estimated");
  });

  test("explains an absent cost rather than printing nothing", () => {
    expect(costLine({ inputTokens: 10 })).toBe("— (no prices for this model)");
  });
});

describe("usageLine", () => {
  test("prints the cost beside the tokens, once there is one", () => {
    expect(usageLine({ inputTokens: 10, outputTokens: 2, costMicros: 4_075 })).toBe(
      "10 in, 2 out, ~$0.0041",
    );
  });

  test("prints no money at all when nothing priced the call", () => {
    expect(usageLine({ inputTokens: 10, outputTokens: 2 })).toBe("10 in, 2 out");
  });
});

describe("formatMessage", () => {
  test("heads the body with an index and a role", () => {
    const lines = formatMessage({ role: "user", content: "hello\nthere" }, { index: 3 });
    expect(lines[0]).toBe("[3] user");
    expect(lines.slice(1)).toEqual(["hello", "there"]);
  });

  test("renders tool calls and results rather than raw JSON parts", () => {
    const lines = formatMessage({
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: "c1", toolName: "grep", input: { pattern: "x" } }],
    });
    expect(lines[1]).toBe('grep({"pattern":"x"})');
  });

  /**
   * The same seam the live stream uses, so a session reads the same whether it
   * is being had or being re-read. Without it the history stays on raw
   * arguments — which is what the test above shows.
   */
  test("a resumed conversation reads like the turn that produced it", () => {
    const tools = {
      call: (name: string, input: unknown) =>
        name === "grep" ? String((input as { pattern: string }).pattern) : undefined,
      // Reads a field on purpose: a describer that ignored its argument would
      // pass whether or not the stored result was unwrapped first.
      result: (name: string, output: unknown) =>
        name === "grep"
          ? `${String((output as { matchCount: number }).matchCount)} matches`
          : undefined,
    };

    const lines = formatMessage(
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "c1", toolName: "grep", input: { pattern: "x" } },
        ],
      },
      { tools },
    );
    expect(lines[1]).toBe("grep(x)");

    // Stored the way the loop stores it: the text a model reads, not the value
    // the tool returned. Describing the wrapper instead would answer with
    // confident nonsense, so the formatter unwraps first.
    const result = {
      type: "tool-result",
      toolCallId: "c1",
      toolName: "grep",
      output: { type: "text", value: JSON.stringify({ matchCount: 3, matches: [] }) },
    } as const;

    // Alone, as `sessions show` lists it, the answer names its tool.
    const back = formatMessage({ role: "tool", content: [result] }, { tools });
    expect(back[1]).toBe("grep  3 matches");

    // Under its own call, as a replay pairs them, it hangs from it like the live stream's.
    const paired = formatMessage(
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "c1", toolName: "grep", input: { pattern: "x" } },
          result,
        ],
      } as never,
      { tools },
    );
    expect(paired.slice(1)).toEqual(["grep(x)", "  ⎿ 3 matches"]);
  });

  test("a failed call comes back as the error the model saw", () => {
    const lines = formatMessage({
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "c1",
          toolName: "read_file",
          output: { type: "error-text", value: "Cannot read \"x\"" },
        },
      ],
    });
    expect(lines[1]).toBe('read_file  Cannot read "x"');
  });

  /**
   * The cap is on data, not on what was said.
   *
   * It used to be on the whole message, which cut the model's own answer off
   * mid-sentence — and the last answer is precisely what somebody resuming a
   * conversation came back to read.
   */
  test("a tool result that would drown the transcript is cut", () => {
    const lines = formatMessage(
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "c1",
            toolName: "grep",
            output: { type: "text", value: "x".repeat(5_000) },
          },
        ],
      },
      { limit: 100 },
    );

    expect(lines.join("\n")).toContain("…");
    expect(lines.join("\n").length).toBeLessThan(200);
  });

  test("prose is not cut, however long the model went on", () => {
    const lines = formatMessage({ role: "assistant", content: "x".repeat(5_000) }, { limit: 100 });
    expect(lines.join("\n")).not.toContain("(truncated)");
    expect(lines.join("\n").length).toBeGreaterThan(5_000);
  });
});

/**
 * The complaint this answers: `chat --continue` replayed the conversation as
 * its own source — `## heading`, `**bold**`, backticks — while the very same
 * words had arrived as rendered prose while they were streaming. Two roads to
 * one look, which is the illness this project keeps naming.
 */
describe("a replayed answer reads like the one that streamed", () => {
  const answer = "## Heading\n\nSome **bold** words.";

  test("the model's own words go through markdown when there is a theme", () => {
    const lines = formatMessage({ role: "assistant", content: answer }, { theme: ansiTheme });
    const body = lines.slice(1).join("\n");

    // Rendered, not echoed: the asterisks are gone and something painted the
    // word that was inside them.
    expect(body).not.toContain("**bold**");
    expect(body).toContain("bold");
    expect(body).toContain(ESC);
  });

  test("a prompt is left as typed, because it is not the model's markdown", () => {
    const lines = formatMessage({ role: "user", content: answer }, { theme: ansiTheme });
    expect(lines.slice(1).join("\n")).toContain("**bold**");
  });

  test("without a theme the source comes back, which is what a log wants", () => {
    const lines = formatMessage({ role: "assistant", content: answer });
    expect(lines.slice(1).join("\n")).toContain("**bold**");
  });

  test("a caller can ask either way regardless of the theme", () => {
    const off = formatMessage(
      { role: "assistant", content: answer },
      { theme: ansiTheme, markdown: false },
    );
    expect(off.slice(1).join("\n")).toContain("**bold**");

    const on = formatMessage({ role: "assistant", content: answer }, { markdown: true });
    expect(on.slice(1).join("\n")).not.toContain("**bold**");
  });

  test("tool calls beside the prose are still lines of their own", () => {
    const lines = formatMessage(
      {
        role: "assistant",
        content: [
          { type: "text", text: "Reading it:" },
          { type: "tool-call", toolCallId: "c1", toolName: "grep", input: { pattern: "x" } },
        ],
      },
      { theme: ansiTheme },
    );

    // The call line must not go through the renderer: `**/*.ts` in an argument
    // is a glob, and markdown would read the stars as emphasis.
    expect(lines.some((line) => stripAnsi(line) === 'grep({"pattern":"x"})')).toBe(true);
  });
});

describe("formatTask", () => {
  const task = { type: "task", id: "k3f9qa", label: "bash(bun test)" } as const;

  test("one line per ending, and none for a start", () => {
    expect(formatTask({ ...task, state: "finished", durationMs: 184_211, output: {} })).toBe(
      "task k3f9qa finished · bash(bun test) · 3m 04s",
    );
    expect(
      formatTask({
        ...task,
        state: "failed",
        durationMs: 184_211,
        error: { code: "tool/failed", message: "no", details: {} },
      }),
    ).toBe("task k3f9qa failed · bash(bun test) · 3m 04s");
    expect(formatTask({ ...task, state: "lost" })).toBe("task k3f9qa is gone · bash(bun test)");
    expect(
      formatTask({ ...task, state: "started", toolName: "bash", toolCallId: "c1" }),
    ).toBeUndefined();
  });

  test("a stop says who stopped it", () => {
    const stopped = (by: "user" | "model" | "host") =>
      formatTask({ ...task, state: "stopped", durationMs: 1, by });

    expect(stopped("user")).toBe("task k3f9qa stopped by the user · bash(bun test)");
    expect(stopped("model")).toBe("task k3f9qa stopped by the model · bash(bun test)");
    expect(stopped("host")).toBe("task k3f9qa stopped when the session ended · bash(bun test)");
  });
});

describe("a notice the host wrote", () => {
  test("is headed as a notice, never as something the user typed", () => {
    const lines = formatMessage(hostMessage("[Background task k3f9qa finished.]\nTask: bash(bun test)"), {
      index: 3,
    });

    expect(lines).toEqual(["[3] notice", "[Background task k3f9qa finished.]", "Task: bash(bun test)"]);
  });

  test("what a person typed keeps its own heading", () => {
    expect(formatMessage({ role: "user", content: "hi" })[0]).toBe("user");
  });
});

describe("formatRecord", () => {
  const base = { seq: 7, ts: 1_700_000_000_000 };

  test("names the record type and its distinguishing field", () => {
    const usage: SessionRecord = { ...base, type: "usage", usage: { inputTokens: 12 } };
    expect(formatRecord(usage)).toContain("usage");
    expect(formatRecord(usage)).toContain("12 in");
  });

  test("renders every record type the log can hold", () => {
    // `--raw` is read when something has gone wrong with a session, so a record
    // type it cannot name is a blank line exactly when one is least welcome.
    const records: SessionRecord[] = [
      {
        ...base,
        type: "header",
        formatVersion: 3,
        sdkMajor: 7,
        id: "s1",
        createdAt: base.ts,
        meta: { source: "run" },
      },
      { ...base, type: "message", message: { role: "user", content: "hi" } },
      {
        ...base,
        type: "compaction",
        summary: "…",
        keptMessages: 4,
        droppedMessages: 20,
        tokensBefore: 90_000,
        tokensAfter: 6_000,
      },
      { ...base, type: "meta", meta: { model: "vendor/model" } },
    ];

    const lines = records.map((record) => formatRecord(record));
    expect(lines[0]).toContain("format=3");
    expect(lines[1]).toContain("message");
    expect(lines[2]).toContain("90000→6000");
    expect(lines[3]).toContain("vendor/model");
    for (const line of lines) expect(line.trim()).not.toBe("#7");
  });

  test("a task record says which task, what became of it and what it was", () => {
    const started: SessionRecord = {
      ...base,
      type: "task",
      id: "k3f9qa",
      state: "started",
      label: "bash(bun run dev)",
      toolName: "bash",
      toolCallId: "c1",
    };
    const stopped: SessionRecord = {
      ...base,
      type: "task",
      id: "k3f9qa",
      state: "stopped",
      label: "bash(bun run dev)",
      durationMs: 5_000,
      by: "user",
    };

    expect(formatRecord(started)).toBe("#7 task      k3f9qa started bash(bun run dev)");
    expect(formatRecord(stopped)).toBe("#7 task      k3f9qa stopped by user bash(bun run dev)");
  });

  test("flattens tool results and names parts it does not know", () => {
    const lines = formatMessage({
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "c1",
          toolName: "grep",
          output: { type: "text", value: "3 hits" },
        },
      ],
    });
    expect(lines[1]).toBe("grep  3 hits");

    // A part nobody has taught this formatter still says what it was, rather
    // than vanishing: a blank where content should be is the worse failure.
    const odd = formatMessage({
      role: "assistant",
      content: [{ type: "file", data: "…", mediaType: "application/pdf" }],
    } as never);
    expect(odd[1]).toBe("(file)");
  });

  test("a prompt shows its words, then a line for each image", () => {
    const lines = formatMessage(
      userMessage({ text: "compare [Image #1] and [Image #2]", attachments: [pngAttachment(1280, 720), pngAttachment(64, 64)] }),
    );
    expect(lines).toEqual([
      "user",
      "compare [Image #1] and [Image #2]",
      "image 1: image/png, 1280×720, 33 B",
      "image 2: image/png, 64×64, 33 B",
    ]);
  });

  test("a stored image that no longer reads is named, not dropped", () => {
    const lines = formatMessage(userMessage("x"));
    expect(lines).toEqual(["user", "x"]);
    expect(formatImage({ data: "AAAA", mediaType: "image/png" }, 1)).toBe("image 1: image/png, unreadable");
  });

  /**
   * Reasoning follows `formatEvent`: off unless asked. `(reasoning)` — the
   * part's *type*, printed where its content belongs — told a reader less than
   * the blank line it took up, and the live stream shows nothing there at all.
   */
  test("reasoning is dropped by default and shown as itself when asked", () => {
    const message = {
      role: "assistant" as const,
      content: [
        { type: "reasoning", text: "let me think" },
        { type: "text", text: "the answer" },
      ],
    };

    const quiet = formatMessage(message as never);
    expect(quiet.join("\n")).not.toContain("let me think");
    expect(quiet.join("\n")).not.toContain("(reasoning)");
    expect(quiet.join("\n")).toContain("the answer");

    const loud = formatMessage(message as never, { reasoning: true });
    expect(loud.join("\n")).toContain("let me think");
  });

  /**
   * A listing is scanned by role; a transcript is read. The live stream heads
   * the prompt and nothing else, so a replay must not write `assistant` over
   * words that are obviously the model's.
   */
  test("labels: 'user' heads the prompt and nothing else", () => {
    const answer = formatMessage(
      { role: "assistant", content: "the answer" },
      { labels: "user" },
    );
    expect(answer).toEqual(["the answer"]);

    const prompt = formatMessage({ role: "user", content: "the question" }, { labels: "user" });
    expect(prompt).toEqual(["user", "the question"]);

    // The default is still the listing's, so `sessions show` is untouched.
    expect(formatMessage({ role: "assistant", content: "x" })[0]).toBe("assistant");
  });

  test("a checkpoint shows what a listing would read off it", () => {
    const checkpoint: SessionRecord = {
      ...base,
      type: "checkpoint",
      messages: 4,
      usage: { costMicros: 1_000, costSource: "provider" },
      title: "fix the loader",
      model: "vendor/model",
    };
    const line = formatRecord(checkpoint);
    expect(line).toContain("messages=4");
    expect(line).toContain('title="fix the loader"');
    expect(line).toContain("model=vendor/model");
    expect(line).toContain("$0.0010");
  });
});

describe("formatApproval", () => {
  test("says who decided, why, and what deciding cost", () => {
    const line = formatApproval({
      seq: 1,
      ts: 0,
      type: "approval",
      toolCallId: "c1",
      toolName: "write_file",
      decision: "approved",
      decidedBy: "classifier",
      reason: "inside the workspace",
      usage: { inputTokens: 11, outputTokens: 7 },
    });

    expect(line).toContain("write_file: approved by classifier");
    expect(line).toContain("inside the workspace");
    expect(line).toContain("cost: 11 in, 7 out");
  });
});

describe("formatModelIdentity", () => {
  test("names the model, the provider and the profile", () => {
    expect(formatModelIdentity({ model: "m", provider: "p", profile: "fast" })).toBe(
      'p:m (profile "fast")',
    );
  });

  test("shows which upstream actually served it, when the log knows", () => {
    // The answer to "why is cacheReadTokens zero".
    expect(formatModelIdentity({ model: "m", routedProvider: "Fireworks" })).toContain(
      "via Fireworks",
    );
  });

  test("does not pretend to know a model an old session never recorded", () => {
    expect(formatModelIdentity({})).toContain("not recorded");
  });
});

describe("formatSessionRow", () => {
  test("carries the title, the kind and the spend", () => {
    const row = formatSessionRow({
      id: "20260830-120000-abcdef",
      title: "fix the loader",
      source: "run",
      updatedAt: 1_700_000_000_000,
      messageCount: 12,
      costMicros: 23_400,
    });

    expect(row).toContain("20260830-120000-abcdef");
    expect(row).toContain("run");
    expect(row).toContain("12 msg");
    expect(row).toContain("$0.0234");
    expect(row).toContain("fix the loader");
  });

  test("an unpriced session shows a dash where the money goes", () => {
    const row = formatSessionRow({ id: "s1", updatedAt: 0, messageCount: 0 });
    expect(row).toContain("—");
    expect(row).toContain("(no title)");
  });
});
