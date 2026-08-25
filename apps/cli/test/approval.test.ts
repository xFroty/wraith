import { describe, expect, test } from "bun:test";
import type { ApprovalHandler, ApprovalRequest } from "@wraith-ai/core";
import { chainApproval, terminalApproval } from "../src/approval";
import { captureIO } from "../src/io";

/**
 * L1 — the composition, not the prompt.
 *
 * Reading a keypress needs a terminal, so the part worth testing without one is
 * the order the handlers run in: M5.5 hangs a classifier off this, and getting
 * the direction wrong would make automatic mode stricter than answering by hand.
 */

const request: ApprovalRequest = {
  approvalId: "a1",
  toolCallId: "c1",
  toolName: "bash",
  input: { command: "ls" },
  danger: "exec",
  claim: {},
  summary: "bash ls",
};

const always = (answer: Awaited<ReturnType<ApprovalHandler>>, calls: string[], name: string) =>
  (async () => {
    calls.push(name);
    return answer;
  }) as ApprovalHandler;

describe("the terminal prompt", () => {
  const answering = (...answers: string[]) => {
    const io = captureIO({ interactive: true });
    const asked: string[] = [];
    let index = 0;
    const approval = terminalApproval(io, {
      question: async (prompt) => {
        asked.push(prompt);
        return answers[index++] ?? "";
      },
    });
    return { io, asked, approval };
  };

  test("accepts an explicit yes", async () => {
    const { approval } = answering("y");
    expect(await approval.handler(request)).toMatchObject({ decision: "approved" });
  });

  /**
   * The rule this protects: a prompt that reads a stray keypress as consent is
   * worse than having no prompt at all.
   */
  test.each(["n", "", "  ", "maybe", "Y E S", "yolo"])(
    "treats %p as a refusal",
    async (answer) => {
      const { approval } = answering(answer);
      expect(await approval.handler(request)).toMatchObject({ decision: "denied" });
    },
  );

  test("is case- and whitespace-insensitive about yes", async () => {
    const { approval } = answering("  YES  ");
    expect(await approval.handler(request)).toMatchObject({ decision: "approved" });
  });

  test("'a' approves the rest of the run without asking again", async () => {
    const { approval, asked } = answering("a");

    expect(await approval.handler(request)).toMatchObject({ decision: "approved" });
    expect(await approval.handler(request)).toMatchObject({ decision: "approved" });
    expect(asked).toHaveLength(1);
  });

  test("asks on stderr, so redirecting stdout does not hide the question", async () => {
    const { approval, io } = answering("n");
    await approval.handler(request);

    expect(io.stdout()).toBe("");
    expect(io.stderr()).toContain("bash ls");
    approval.close();
  });
});

describe("chainApproval", () => {
  test("with nothing to chain there is no handler, which means nobody is asked", () => {
    expect(chainApproval()).toBeUndefined();
    expect(chainApproval(undefined)).toBeUndefined();
  });

  test("a single handler is passed through unwrapped", () => {
    const calls: string[] = [];
    const only = always("approved", calls, "only");
    expect(chainApproval(only)).toBe(only);
  });

  test("an approval stops the chain before the person is bothered", async () => {
    const calls: string[] = [];
    const chained = chainApproval(
      always("approved", calls, "automatic"),
      always("denied", calls, "human"),
    );

    expect(await chained?.(request)).toBe("approved");
    expect(calls).toEqual(["automatic"]);
  });

  /**
   * The direction that matters: the automatic handler exists to spare the
   * human the obvious calls, so what it will not wave through has to reach the
   * human rather than be refused on their behalf.
   */
  test("a refusal falls through to the next handler", async () => {
    const calls: string[] = [];
    const chained = chainApproval(
      always({ decision: "denied", decidedBy: "classifier" }, calls, "automatic"),
      always("approved", calls, "human"),
    );

    expect(await chained?.(request)).toBe("approved");
    expect(calls).toEqual(["automatic", "human"]);
  });

  test("when everyone refuses, the last answer is the one reported", async () => {
    const calls: string[] = [];
    const chained = chainApproval(
      always({ decision: "denied", decidedBy: "classifier" }, calls, "automatic"),
      always({ decision: "denied", reason: "the user declined at the prompt" }, calls, "human"),
    );

    expect(await chained?.(request)).toMatchObject({
      decision: "denied",
      reason: "the user declined at the prompt",
    });
  });
});
