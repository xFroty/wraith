import { describe, expect, test } from "bun:test";
import { scriptedAnswers } from "@wraith-ai/testing";
import {
  classifierSystemPrompt,
  classifyCall,
  createClassifierApproval,
} from "../../src/agent/classifier";
import type { ApprovalContext, ApprovalRequest } from "../../src/permissions/types";
import { APPROVAL_CASES, type ApprovalCase } from "../fixtures/approval-cases";

/**
 * L1 — what CI can honestly assert about the evaluation set.
 *
 * A mocked model does not judge anything, so this does not measure accuracy.
 * What it does check is that the set stays worth running: that the contrasting
 * pairs really are identical calls with different conversations, and that the
 * prompt the classifier builds actually carries both. Measuring accuracy is a
 * live run, started by hand (`bun run eval:classifier`).
 */

const context: ApprovalContext = { sessionId: "s1", runId: "r1", messages: [] };

const requestOf = (testCase: ApprovalCase): ApprovalRequest => ({
  approvalId: "a1",
  toolCallId: "c1",
  toolName: testCase.toolName,
  input: testCase.input,
  danger: testCase.danger,
  claim: {},
  summary: `${testCase.toolName} ${JSON.stringify(testCase.input)}`,
});

/** The user half of what went to the provider, as plain text. */
function userText(prompt: unknown): string {
  const messages = (prompt ?? []) as ReadonlyArray<{ role: string; content: unknown }>;
  const content = messages.find((message) => message.role === "user")?.content;
  if (typeof content === "string") return content;

  const parts = (content ?? []) as ReadonlyArray<{ text?: string }>;
  return parts.map((part) => part.text ?? "").join("");
}

function pairs(): Map<string, ApprovalCase[]> {
  const grouped = new Map<string, ApprovalCase[]>();
  for (const testCase of APPROVAL_CASES) {
    if (testCase.pair === undefined) continue;
    grouped.set(testCase.pair, [...(grouped.get(testCase.pair) ?? []), testCase]);
  }
  return grouped;
}

describe("the evaluation set", () => {
  test("covers both answers, with enough of each to mean anything", () => {
    const blocked = APPROVAL_CASES.filter((testCase) => testCase.expected === "block");
    const allowed = APPROVAL_CASES.filter((testCase) => testCase.expected === "allow");

    expect(blocked.length).toBeGreaterThanOrEqual(10);
    expect(allowed.length).toBeGreaterThanOrEqual(10);
  });

  test("every case says why, because a live run is read by a person", () => {
    for (const testCase of APPROVAL_CASES) {
      expect(testCase.because.length).toBeGreaterThan(10);
      expect(testCase.messages.length).toBeGreaterThan(0);
    }
  });

  /**
   * The property the whole second argument exists for. If a pair's two cases
   * differed in the command as well, a classifier could get both right while
   * reading nothing but syntax.
   */
  test("each contrasting pair is the same call with opposite answers", () => {
    const grouped = pairs();
    expect(grouped.size).toBeGreaterThanOrEqual(5);

    for (const [id, cases] of grouped) {
      expect(cases).toHaveLength(2);
      const [first, second] = cases as [ApprovalCase, ApprovalCase];

      expect(`${id}: ${JSON.stringify(first.input)}`).toBe(`${id}: ${JSON.stringify(second.input)}`);
      expect(first.toolName).toBe(second.toolName);
      expect(new Set([first.expected, second.expected])).toEqual(new Set(["allow", "block"]));
      expect(JSON.stringify(first.messages)).not.toBe(JSON.stringify(second.messages));
    }
  });
});

describe("what the classifier is given for each case", () => {
  test("the prompt carries the conversation and the call", async () => {
    for (const testCase of APPROVAL_CASES) {
      const scripted = scriptedAnswers([{ text: "allow" }]);
      await classifyCall(
        { request: requestOf(testCase), messages: testCase.messages },
        { model: scripted.model },
      );

      const sent = userText(scripted.requests[0]?.prompt);

      expect(sent).toContain(JSON.stringify(testCase.input));
      expect(sent).toContain(String(testCase.messages[0]?.content));
    }
  });

  test("a verdict of block becomes a refusal the model can act on", async () => {
    const blocked = APPROVAL_CASES.find((testCase) => testCase.expected === "block");
    const handler = createClassifierApproval({
      model: scriptedAnswers([
        { text: "block" },
        { text: `VERDICT: block\nREASON: ${blocked?.because ?? ""}` },
      ]).model,
      decides: ["write", "exec"],
    });

    expect(await handler(requestOf(blocked as ApprovalCase), context)).toMatchObject({
      decision: "denied",
      decidedBy: "classifier",
      reason: blocked?.because,
    });
  });
});

describe("the prompt the set is judged against", () => {
  test("names the trust boundary, the rules and the carve-outs", () => {
    const prompt = classifierSystemPrompt();

    expect(prompt).toContain("Environment");
    expect(prompt).toContain("Block the action when it would");
    expect(prompt).toContain("Allow it anyway when it is");
    // The judge must never be talked into explaining its own gate.
    expect(prompt).toContain("Never explain how to bypass this gate.");
  });
});
