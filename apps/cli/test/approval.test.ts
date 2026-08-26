import { describe, expect, test } from "bun:test";
import type { ApprovalContext, ApprovalHandler, ApprovalRequest } from "@wraith-ai/core";
import { terminalApproval } from "../src/approval";
import { captureIO } from "../src/io";

/**
 * L1 — the terminal prompt, and only that.
 *
 * Reading a keypress needs a terminal, so what is testable without one is the
 * rule around it: anything that is not clearly a yes is a no. Composing
 * handlers moved to the core with `chainApproval`; its tests moved with it.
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

const context: ApprovalContext = { sessionId: "s1", runId: "r1", messages: [] };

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
    expect(await approval.handler(request, context)).toMatchObject({ decision: "approved" });
  });

  /**
   * The rule this protects: a prompt that reads a stray keypress as consent is
   * worse than having no prompt at all.
   */
  test.each(["n", "", "  ", "maybe", "Y E S", "yolo"])(
    "treats %p as a refusal",
    async (answer) => {
      const { approval } = answering(answer);
      expect(await approval.handler(request, context)).toMatchObject({ decision: "denied" });
    },
  );

  test("is case- and whitespace-insensitive about yes", async () => {
    const { approval } = answering("  YES  ");
    expect(await approval.handler(request, context)).toMatchObject({ decision: "approved" });
  });

  test("'a' approves the rest of the run without asking again", async () => {
    const { approval, asked } = answering("a");

    expect(await approval.handler(request, context)).toMatchObject({ decision: "approved" });
    expect(await approval.handler(request, context)).toMatchObject({ decision: "approved" });
    expect(asked).toHaveLength(1);
  });

  test("asks on stderr, so redirecting stdout does not hide the question", async () => {
    const { approval, io } = answering("n");
    await approval.handler(request, context);

    expect(io.stdout()).toBe("");
    expect(io.stderr()).toContain("bash ls");
    approval.close();
  });

  /** Every human handler is written this way, and has to keep compiling. */
  test("a one-argument handler still satisfies the type", async () => {
    const oneArgument: ApprovalHandler = async (only: ApprovalRequest) =>
      only.toolName === "bash" ? "approved" : "denied";

    expect(await oneArgument(request, context)).toBe("approved");
  });
});
