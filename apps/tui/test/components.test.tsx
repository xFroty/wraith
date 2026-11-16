import { describe, expect, test } from "bun:test";
import { renderToString } from "ink";
import { defaultCompactionPolicy } from "@wraith-ai/core";
import { plainText } from "@wraith-ai/testing";
import { ActivityLine, activityStyle, clockText } from "../src/components/ActivityLine";
import { ApprovalCard } from "../src/components/ApprovalCard";
import { StatusBar } from "../src/components/StatusBar";
import type { Activity, TuiState } from "../src/state";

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
    transcript: [],
    pending: [],
    glyphs: "unicode",
    cwd: "~/project",
    queue: [],
    status: "idle",
    permission: "ask",
    modes: ["ask", "auto"],
    permissions: {},
    approvalChoice: 0,
    model: { ref: "default", id: "some/model", provider: "vendor" },
    draft: "",
    cursor: 0,
    attachments: [],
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
    // because zero is true for Ollama and a lie for a company gateway.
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
    const bar = drawn(<StatusBar state={state({ status: "running", queue: [{ text: "one", attachments: [] }, { text: "two", attachments: [] }] })} />);

    expect(bar).toContain("running");
    expect(bar).toContain("+2 queued");
  });

  /**
   * Always marked as an estimate: the session total is a sum over turns and the
   * summary does not say where each figure came from. Understating confidence
   * in a real invoice is the harmless half of that trade; presenting an
   * estimate as one is the half that matters.
   */
  test("marks the running cost as an estimate", () => {
    expect(drawn(<StatusBar state={state({ costMicros: 12_345 })} />)).toContain("~$0.0123");
  });
});

describe("the activity line", () => {
  const busy = (activity: Partial<Activity> = {}, patch: Partial<TuiState> = {}): TuiState =>
    state({
      status: "running",
      activity: { since: Date.now(), kind: "waiting", tools: [], ...activity },
      ...patch,
    });

  test("says nothing between turns", () => {
    expect(drawn(<ActivityLine state={state()} />).trim()).toBe("");
  });

  test("names what the turn is doing and how long it has run", () => {
    const line = drawn(<ActivityLine state={busy({ kind: "thinking", since: Date.now() - 83_000 })} />);
    expect(line.trim()).toBe("✻ Thinking… (1m 23s)");
  });

  test("calls running side by side read as the first one and how many more", () => {
    const line = drawn(<ActivityLine state={busy({ kind: "running", tools: ["grep", "glob", "read_file"] })} />);
    expect(line).toContain("Running grep +2…");
  });

  test("a card waiting on a person says so, whatever the model was doing", () => {
    const line = drawn(<ActivityLine state={busy({ kind: "running", tools: ["bash"] }, asking())} />);
    expect(line).toContain("Waiting for you…");
  });

  test("is faded until the model answers, and lit from its first chunk on", () => {
    const of = (kind: Activity["kind"], card = false) =>
      activityStyle({ since: 0, kind, tools: [] }, card);
    expect(of("waiting")).toEqual({ dimColor: true });
    expect(of("working").color).toBeDefined();
    // The model answered long ago; it is a person who is being waited on.
    expect(of("waiting", true).color).toBeDefined();
  });

  test("a terminal without Unicode gets an ASCII star", () => {
    expect(drawn(<ActivityLine state={busy({}, { glyphs: "ascii" })} />).trim()).toBe("* Waiting… (0s)");
  });

  test("the clock counts whole seconds, so it never says 0 ms", () => {
    expect(clockText(400)).toBe("0s");
    expect(clockText(59_999)).toBe("59s");
    expect(clockText(64_000)).toBe("1m 04s");
  });
});

function asking(patch: Partial<TuiState> = {}): TuiState {
  return state({
    approval: {
      request: {
        approvalId: "a1",
        toolCallId: "c1",
        toolName: "bash",
        input: { command: "rm -rf build" },
        danger: "exec",
        claim: {},
        summary: "run: rm -rf build",
      },
      run: "session-1\nrun-1",
      resolve: () => {},
    },
    ...patch,
  });
}

describe("the approval card", () => {
  test("shows the tool, what it would do, and the rows that answer", () => {
    const card = drawn(<ApprovalCard state={asking()} />);

    expect(card).toContain("bash");
    expect(card).toContain("run: rm -rf build");
    expect(card).toContain("rm -rf build");
    expect(card).toContain("allow once");
    expect(card).toContain("refuse");
    expect(card).not.toContain("asked by agent");
  });

  // An agent in the background asks while the person is reading something else.
  test("says whose question it is when an agent the session started asks", () => {
    const open = asking().approval;
    const card = drawn(
      <ApprovalCard
        state={asking({
          approval: open === undefined ? undefined : { ...open, agent: "general · fix the tests" },
        })}
      />,
    );

    expect(card).toContain("asked by agent general · fix the tests");
  });

  test("a call with no arguments does not draw an empty line for them", () => {
    const card = drawn(
      <ApprovalCard
        state={asking({
          approval: {
            request: {
              approvalId: "a2",
              toolCallId: "c2",
              toolName: "list_dir",
              input: undefined,
              danger: "read",
              claim: {},
              summary: "list the workspace",
            },
            run: "session-1\nrun-1",
            resolve: () => {},
          },
        })}
      />,
    );

    expect(card).toContain("list the workspace");
  });

  /** A write's arguments are a file body in JSON; the diff is the answer to "what changes". */
  test("a write shows its diff instead of its arguments", () => {
    const card = drawn(
      <ApprovalCard
        state={asking({
          approval: {
            request: {
              approvalId: "a3",
              toolCallId: "c3",
              toolName: "edit_file",
              input: { path: "a.ts", old_string: "SOURCE-JSON", new_string: "y" },
              danger: "write",
              claim: {},
              summary: "edit_file(a.ts)",
            },
            run: "session-1\nrun-1",
            diff: ["+1 −1", "@@ -3 +3 @@", "- old line", "+ new line"],
            resolve: () => {},
          },
        })}
      />,
    );

    expect(card).toContain("- old line");
    expect(card).toContain("+ new line");
    expect(card).not.toContain("SOURCE-JSON");
  });

  /**
   * The cursor has to be visible on the row it is on. Colour cannot carry it —
   * Ink emits none without a terminal, so a test asserting "this row is blue"
   * asserts nothing (see `theme.test.ts`) — which is why the marker is a
   * character and not only a style.
   */
  test("marks the row the cursor is on", () => {
    expect(drawn(<ApprovalCard state={asking()} />)).toContain("❯ 1. allow once");
    expect(drawn(<ApprovalCard state={asking({ approvalChoice: 1 })} />)).toContain(
      "❯ 2. allow for the rest",
    );
  });

  /**
   * A row that would hand the next decision to a classifier there is none of
   * has to say so, not disappear and not silently do nothing.
   */
  test("says why the classifier row cannot be chosen", () => {
    // Short on purpose: a longer reason wraps inside the box and the assertion
    // would then be about where the break landed rather than about the reason.
    const card = drawn(<ApprovalCard state={asking({ classifierProblem: "no key" })} />);

    expect(card).toContain("let the classifier decide");
    expect(card).toContain("unavailable: no key");
  });

  test("offers no classifier row in a session that cannot reach auto", () => {
    const card = drawn(<ApprovalCard state={asking({ permission: "yolo", modes: ["yolo"] })} />);

    expect(card).not.toContain("classifier");
    expect(card).toContain("allow once");
  });

  /** In `auto` the row would promise what just failed to happen. */
  test("offers no classifier row when the classifier is already in the chain", () => {
    const card = drawn(<ApprovalCard state={asking({ permission: "auto" })} />);

    expect(card).not.toContain("classifier");
  });

  /**
   * No row enters `yolo`, and this is the assertion that keeps it that way: a
   * blanket approval one keystroke from a question is `--yolo` reached by
   * accident, and the flag exists so that decision leaves a trace.
   */
  test("no row offers to skip the checks", () => {
    const card = drawn(<ApprovalCard state={asking({ modes: ["ask", "auto", "yolo"] })} />);

    expect(card).not.toContain("yolo");
  });
});
