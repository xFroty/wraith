import { describe, expect, test } from "bun:test";
import { chainApproval } from "../../src/permissions/chain";
import type { ApprovalContext, ApprovalHandler, ApprovalRequest } from "../../src/permissions/types";

/**
 * L1 — the one rule inside the chain, in both directions.
 *
 * The difference between "refused" and "did not answer" is the whole mechanism:
 * one ends the question, the other passes it to a person. Every case here is
 * that distinction seen from a different angle.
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

const always = (answer: Awaited<ReturnType<ApprovalHandler>>, calls: string[], name: string) =>
  (async () => {
    calls.push(name);
    return answer;
  }) as ApprovalHandler;

describe("chainApproval", () => {
  test("with nothing to chain there is no handler, which means nobody is asked", () => {
    expect(chainApproval()).toBeUndefined();
    expect(chainApproval(undefined)).toBeUndefined();
  });

  test("a single handler is passed through unwrapped", () => {
    const only = always("approved", [], "only");
    expect(chainApproval(only)).toBe(only);
  });

  test("an approval stops the chain before the person is bothered", async () => {
    const calls: string[] = [];
    const chained = chainApproval(
      always("approved", calls, "automatic"),
      always("denied", calls, "human"),
    );

    expect(await chained?.(request, context)).toBe("approved");
    expect(calls).toEqual(["automatic"]);
  });

  /**
   * The half that decides whether the escalation counter means anything: a
   * refusal is an answer. It goes back to the model as a tool result, the model
   * takes another route, and only a session that keeps collecting refusals
   * reaches a person.
   */
  test("a refusal ends the chain rather than waking the human", async () => {
    const calls: string[] = [];
    const chained = chainApproval(
      always(
        { decision: "denied", decidedBy: "classifier", reason: "sends .env off-box" },
        calls,
        "automatic",
      ),
      always("approved", calls, "human"),
    );

    expect(await chained?.(request, context)).toMatchObject({
      decision: "denied",
      decidedBy: "classifier",
    });
    expect(calls).toEqual(["automatic"]);
  });

  /** The other half: silence is not a verdict, so it travels. */
  test("silence passes the question to the next handler", async () => {
    const calls: string[] = [];
    const chained = chainApproval(
      always(undefined, calls, "automatic"),
      always("approved", calls, "human"),
    );

    expect(await chained?.(request, context)).toBe("approved");
    expect(calls).toEqual(["automatic", "human"]);
  });

  test("when nobody answers, nobody was asked", async () => {
    const calls: string[] = [];
    const chained = chainApproval(
      always(undefined, calls, "automatic"),
      always(undefined, calls, "also-automatic"),
    );

    expect(await chained?.(request, context)).toBeUndefined();
    expect(calls).toEqual(["automatic", "also-automatic"]);
  });

  test("every link is given the same conversation to judge", async () => {
    const seen: ApprovalContext[] = [];
    const record = (answer: Awaited<ReturnType<ApprovalHandler>>): ApprovalHandler =>
      async (_request, given) => {
        seen.push(given);
        return answer;
      };

    const chained = chainApproval(record(undefined), record("approved"));
    await chained?.(request, context);

    expect(seen).toEqual([context, context]);
  });

  test("a one-argument handler still satisfies the type, and still gets asked", async () => {
    const oneArgument: ApprovalHandler = async (only: ApprovalRequest) =>
      only.toolName === "bash" ? "approved" : "denied";

    const chained = chainApproval(async () => undefined, oneArgument);
    expect(await chained?.(request, context)).toBe("approved");
  });
});
