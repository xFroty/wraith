import { describe, expect, test } from "bun:test";
import { renderToString } from "ink";
import { createSession, defaultCompactionPolicy } from "@wraith-ai/core";
import { plainText } from "@wraith-ai/testing";
import { ApprovalCard } from "../src/components/ApprovalCard";
import { StatusBar } from "../src/components/StatusBar";
import type { TuiState } from "../src/state";

/**
 * The two components carrying information that is not a line of transcript.
 *
 * Rendered on their own rather than through the whole application: the queue
 * counter and the context meter only appear in states the turn loop passes
 * through in milliseconds, and a test that had to catch them mid-flight would
 * be measuring timing rather than layout.
 */

function state(patch: Partial<TuiState> = {}): TuiState {
  return {
    session: createSession("s1"),
    transcript: [],
    pending: [],
    queue: [],
    status: "idle",
    permission: "ask",
    model: { ref: "default", id: "some/model", provider: "vendor" },
    draft: "",
    cursor: 0,
    history: [],
    scroll: 0,
    frame: "classic",
    ...patch,
  };
}

function drawn(node: Parameters<typeof renderToString>[0]): string {
  return plainText(renderToString(node));
}

describe("the status bar", () => {
  test("names the model, the mode and nothing it does not know", () => {
    const bar = drawn(<StatusBar state={state()} />);

    expect(bar).toContain("vendor:some/model");
    expect(bar).toContain("ask");
    expect(bar).toContain("ready");
    // No window size and no price: a dash rather than a percentage or a zero,
    // because zero is true for Ollama and a lie for a company gateway (§5.16.4).
    expect(bar).not.toContain("ctx");
    expect(bar).toContain("—");
  });

  test("draws the meter against the compaction threshold once it knows one", () => {
    const bar = drawn(
      <StatusBar
        state={state({
          contextLimit: 10_000,
          contextPolicy: { ...defaultCompactionPolicy, bufferTokens: 1_000, reserveOutputTokens: 1_000 },
          lastInputTokens: 4_000,
        })}
      />,
    );

    expect(bar).toContain("ctx 50%");
  });

  test("shows what is waiting behind the current turn", () => {
    const bar = drawn(<StatusBar state={state({ status: "running", queue: ["one", "two"] })} />);

    expect(bar).toContain("running");
    expect(bar).toContain("+2 queued");
  });

  /**
   * Always marked as an estimate: the session total is a sum over turns and the
   * summary does not say where each figure came from. Understating confidence
   * in a real invoice is the harmless half of that trade; presenting an
   * estimate as one is the half §5.16 is about.
   */
  test("marks the running cost as an estimate", () => {
    expect(drawn(<StatusBar state={state({ costMicros: 12_345 })} />)).toContain("~$0.0123");
  });
});

describe("the approval card", () => {
  test("shows the tool, what it would do, and the keys that answer", () => {
    const card = drawn(
      <ApprovalCard
        approval={{
          request: {
            approvalId: "a1",
            toolCallId: "c1",
            toolName: "bash",
            input: { command: "rm -rf build" },
            danger: "exec",
            claim: {},
            summary: "run: rm -rf build",
          },
          resolve: () => {},
        }}
      />,
    );

    expect(card).toContain("bash");
    expect(card).toContain("run: rm -rf build");
    expect(card).toContain("rm -rf build");
    expect(card).toContain("y allow");
  });

  test("a call with no arguments does not draw an empty line for them", () => {
    const card = drawn(
      <ApprovalCard
        approval={{
          request: {
            approvalId: "a2",
            toolCallId: "c2",
            toolName: "list_dir",
            input: undefined,
            danger: "read",
            claim: {},
            summary: "list the workspace",
          },
          resolve: () => {},
        }}
      />,
    );

    expect(card).toContain("list the workspace");
  });
});
