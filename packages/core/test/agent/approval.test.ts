import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import {
  collect,
  eventsOfType,
  fixedClock,
  makeTempDir,
  scriptedAnswers,
  scriptedModel,
  sequentialIds,
  testModel,
  type TempDir,
} from "@wraith-ai/testing";
import { createAgent } from "../../src/agent/agent";
import { run } from "../../src/agent/loop";
import { createClassifierApproval, projectTranscript } from "../../src/agent/classifier";
import { createPermissionPolicy } from "../../src/permissions/policy";
import type {
  ApprovalContext,
  ApprovalDecision,
  ApprovalHandler,
  PermissionPolicyConfig,
} from "../../src/permissions/types";
import { applyRecords } from "../../src/session/format";
import { createSession } from "../../src/session/session";
import { builtinToolSource } from "../../src/tools/builtin";
import { createToolRegistry } from "../../src/tools/registry";

/**
 * L2 — the milestone's real subject: a scripted model, the real registry and
 * the real file tools, asserting on the event stream.
 *
 * The scenarios are the mandatory ones: approval, refusal, auto, deny,
 * a path rule stopping a write, and — the one that matters most — a refusal
 * reaching the model as a tool result so the run carries on.
 */

/**
 * Every workspace a test made, not just the last one.
 *
 * A single variable looked equivalent and was not: one test calls `writeNote`
 * twice to compare a run with a judge against one without, and the second call
 * overwrote the handle to the first, which then survived the run in the user's
 * temp directory. One orphan per suite run is invisible for a week and then a
 * heap of `wraith-approval-*` folders nobody can explain.
 */
const workspaces: TempDir[] = [];

afterEach(() => {
  for (const workspace of workspaces.splice(0)) workspace.cleanup();
});

interface Scenario {
  permissions?: Partial<PermissionPolicyConfig>;
  decision?: ApprovalDecision;
  /** Omit the handler entirely, as a head-less host would. */
  withoutHandler?: boolean;
  /** Answer with this instead of the scripted human. */
  approval?: ApprovalHandler;
}

async function writeNote(scenario: Scenario = {}) {
  const dir = makeTempDir("wraith-approval-");
  workspaces.push(dir);
  dir.write({ "notes.txt": "before\n" });

  const asked: string[] = [];
  const contexts: ApprovalContext[] = [];
  const human: ApprovalHandler = async (request, context) => {
    asked.push(request.summary);
    contexts.push(context);
    return scenario.decision ?? "approved";
  };
  const handler = scenario.approval ?? human;

  const registry = await createToolRegistry({
    sources: [builtinToolSource()],
    cwd: dir.path,
    policy: createPermissionPolicy(
      { mode: "ask", rules: [], ...scenario.permissions },
      { cwd: dir.path },
    ),
    ...(scenario.withoutHandler === true ? {} : { approval: handler }),
    newId: sequentialIds(),
  });

  const scripted = scriptedModel([
    {
      text: "Writing. ",
      toolCalls: [
        {
          toolCallId: "c1",
          toolName: "write_file",
          input: { path: "notes.txt", content: "after\n" },
        },
      ],
    },
    { text: "Done." },
  ]);

  const agent = createAgent({
    model: testModel(scripted.model),
    tools: registry,
    now: fixedClock(),
    newId: sequentialIds(),
  });

  const collected = await collect(
    run(agent, { session: createSession("session-1", {}, 0), prompt: "update the note" }),
  );

  return {
    ...collected,
    asked,
    contexts,
    contents: () => readFileSync(dir.file("notes.txt"), "utf8"),
    secondPrompt: () => JSON.stringify(scripted.calls[1]),
  };
}

describe("a write the user approves", () => {
  test("asks once, then runs the tool and finishes the run", async () => {
    const result = await writeNote();

    expect(result.types).toEqual([
      "run-start",
      "step-start",
      "response-start",
      "text-start",
      "text-delta",
      "text-end",
      "tool-input-start",
      "tool-call",
      "step-finish",
      "tool-start",
      "tool-approval-request",
      "tool-approval-resolved",
      "tool-result",
      "step-start",
      "response-start",
      "text-start",
      "text-delta",
      "text-end",
      "step-finish",
      "run-finish",
    ]);

    expect(result.asked).toEqual(["write_file(notes.txt)"]);
    expect(result.contents()).toBe("after\n");
  });

  test("the approval events carry what a UI needs to render the prompt", async () => {
    const result = await writeNote();
    const request = eventsOfType(result.events, "tool-approval-request")[0];

    expect(request?.toolName).toBe("write_file");
    expect(request?.danger).toBe("write");
    expect(request?.toolCallId).toBe("c1");
    expect(eventsOfType(result.events, "tool-approval-resolved")[0]?.decision).toBe("approved");
  });

  test("every event still survives a round trip through JSON", async () => {
    const result = await writeNote();
    for (const event of result.events) {
      expect(JSON.parse(JSON.stringify(event))).toEqual(event);
    }
  });
});

describe("a write the user refuses", () => {
  test("leaves the file alone and tells the model, which carries on", async () => {
    const result = await writeNote({ decision: "denied" });

    expect(result.types).toEqual([
      "run-start",
      "step-start",
      "response-start",
      "text-start",
      "text-delta",
      "text-end",
      "tool-input-start",
      "tool-call",
      "step-finish",
      "tool-start",
      "tool-approval-request",
      "tool-approval-resolved",
      "tool-error",
      "step-start",
      "response-start",
      "text-start",
      "text-delta",
      "text-end",
      "step-finish",
      "run-finish",
    ]);

    expect(result.contents()).toBe("before\n");
    expect(result.result.reason).toBe("stop");
  });

  test("the refusal reaches the model as a tool result, with 'do not retry'", async () => {
    const result = await writeNote({ decision: "denied" });

    expect(result.secondPrompt()).toContain("denied this call");
    expect(result.secondPrompt()).toContain("Do not retry");
  });

  test("with nobody to ask, the call is refused rather than run", async () => {
    const result = await writeNote({ withoutHandler: true });

    expect(result.types).toContain("tool-error");
    expect(result.contents()).toBe("before\n");
  });
});

describe("policy modes", () => {
  test("yolo runs the write without asking anyone", async () => {
    const result = await writeNote({ permissions: { mode: "yolo" } });

    expect(result.types).not.toContain("tool-approval-request");
    expect(result.asked).toEqual([]);
    expect(result.contents()).toBe("after\n");
  });

  test("deny refuses without asking anyone either", async () => {
    const result = await writeNote({ permissions: { mode: "deny" } });

    expect(result.types).not.toContain("tool-approval-request");
    expect(result.asked).toEqual([]);
    expect(result.contents()).toBe("before\n");
    expect(result.secondPrompt()).toContain("Permission denied");
  });
});

describe("a classifier in the approving seat", () => {
  const judging = (answers: Parameters<typeof scriptedAnswers>[0]) => {
    const scripted = scriptedAnswers(answers);
    return {
      scripted,
      handler: createClassifierApproval({ model: scripted.model, decides: ["write"] }),
    };
  };

  test("a refusal leaves the file alone and tells the model why", async () => {
    const { handler } = judging([
      { text: "block" },
      { text: "VERDICT: block\nREASON: the note was not part of what the user asked for" },
    ]);

    const result = await writeNote({ approval: handler });
    const resolved = eventsOfType(result.events, "tool-approval-resolved")[0];

    expect(result.contents()).toBe("before\n");
    expect(resolved).toMatchObject({ decision: "denied", decidedBy: "classifier" });
    expect(resolved?.reason).toContain("not part of what the user asked");
    expect(result.secondPrompt()).toContain("not part of what the user asked");
    expect(result.secondPrompt()).toContain("Do not retry");
  });

  test("an approval runs the tool and is recorded as the classifier's, with its cost", async () => {
    const { handler } = judging([{ text: "allow", inputTokens: 850, outputTokens: 1 }]);

    const result = await writeNote({ approval: handler });
    const resolved = eventsOfType(result.events, "tool-approval-resolved")[0];

    expect(result.contents()).toBe("after\n");
    expect(resolved).toMatchObject({
      decision: "approved",
      decidedBy: "classifier",
      usage: { inputTokens: 850, outputTokens: 1 },
    });
  });

  /**
   * The invariant the architecture rests on: the classifier can only narrow the
   * space of questions, never widen the space of actions. A policy `deny` is
   * settled before anyone is asked, so no answer of its can reopen it.
   */
  test("a deny from the policy never reaches it", async () => {
    const { scripted, handler } = judging([{ text: "allow" }]);

    const result = await writeNote({
      approval: handler,
      permissions: { rules: [{ tool: "write_file", path: "notes.txt", decision: "deny" }] },
    });

    expect(scripted.calls).toEqual([]);
    expect(result.contents()).toBe("before\n");
  });

  test("what it is given to judge includes the call being judged", async () => {
    const seen: string[] = [];
    const result = await writeNote({
      approval: async (_request, context) => {
        seen.push(projectTranscript(context.messages));
        return "approved";
      },
    });

    expect(seen[0]).toContain("USER: update the note");
    expect(seen[0]).toContain("AGENT CALLS write_file");
    expect(seen[0]).toContain("notes.txt");
    // The turn in progress is there; what the agent wrote around it is not.
    expect(seen[0]).not.toContain("Writing.");
    expect(result.contents()).toBe("after\n");
  });
});

describe("a path rule", () => {
  test("stops a write the mode would otherwise have allowed", async () => {
    const result = await writeNote({
      permissions: { mode: "yolo", rules: [{ tool: "write_file", path: "notes.txt", decision: "deny" }] },
    });

    expect(result.types).toContain("tool-error");
    expect(result.contents()).toBe("before\n");
  });

  test("allows the write when the path is in scope, with no prompt", async () => {
    const result = await writeNote({
      permissions: { rules: [{ tool: "write_file", path: "*.txt", decision: "allow" }] },
    });

    expect(result.asked).toEqual([]);
    expect(result.contents()).toBe("after\n");
  });
});

describe("the workspace boundary", () => {
  test("holds even when the policy says allow", async () => {
    const dir = makeTempDir("wraith-escape-");
    workspaces.push(dir);

    const registry = await createToolRegistry({
      sources: [builtinToolSource()],
      cwd: dir.path,
      policy: createPermissionPolicy({ mode: "yolo", rules: [] }, { cwd: dir.path }),
      newId: sequentialIds(),
    });

    const scripted = scriptedModel([
      {
        toolCalls: [
          {
            toolCallId: "c1",
            toolName: "write_file",
            input: { path: "../escaped.txt", content: "no" },
          },
        ],
      },
      { text: "I cannot do that." },
    ]);

    const agent = createAgent({
      model: testModel(scripted.model),
      tools: registry,
      now: fixedClock(),
      newId: sequentialIds(),
    });

    const { events, types } = await collect(
      run(agent, { session: createSession("session-1", {}, 0), prompt: "escape" }),
    );

    expect(types).toContain("tool-error");
    expect(eventsOfType(events, "tool-error")[0]?.error.code).toBe("tool/denied");
    expect(existsSync(dir.file("../escaped.txt"))).toBe(false);
  });
});

/**
 * The property, stated as a deadlock: the handler here refuses to answer until
 * the test has seen the request come out of the stream.
 *
 * If approvals were collected and handed over with the outcome — which is how
 * this once worked — the stream could not yield the request until
 * `execute` returned, and `execute` could not return until the handler answered.
 * The test would hang and fail on the timeout. Passing is the proof.
 */
describe("an approval in flight", () => {
  test("reaches the stream before the tool it is guarding finishes", async () => {
    const dir = makeTempDir("wraith-approval-inflight-");
    workspaces.push(dir);
    dir.write({ "notes.txt": "before\n" });

    let answer: (() => void) | undefined;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });

    const registry = await createToolRegistry({
      sources: [builtinToolSource()],
      cwd: dir.path,
      policy: createPermissionPolicy({ mode: "ask", rules: [] }, { cwd: dir.path }),
      approval: async (): Promise<ApprovalDecision> => {
        await answered;
        return "approved";
      },
      newId: sequentialIds(),
    });

    const scripted = scriptedModel([
      {
        text: "Writing. ",
        toolCalls: [
          {
            toolCallId: "c1",
            toolName: "write_file",
            input: { path: "notes.txt", content: "after\n" },
          },
        ],
      },
      { text: "Done." },
    ]);

    const agent = createAgent({
      model: testModel(scripted.model),
      tools: registry,
      now: fixedClock(),
      newId: sequentialIds(),
    });

    const seen: string[] = [];
    for await (const event of run(agent, {
      session: createSession("session-1", {}, 0),
      prompt: "update the note",
    })) {
      seen.push(event.type);
      // Only now is the handler allowed to answer.
      if (event.type === "tool-approval-request") answer?.();
    }

    expect(seen).toContain("tool-approval-request");
    expect(seen.indexOf("tool-approval-request")).toBeLessThan(seen.indexOf("tool-result"));
    expect(readFileSync(dir.file("notes.txt"), "utf8")).toBe("after\n");
  });

  /**
   * A runner written before `emit` existed hands its events over at the end.
   * It has to keep working, or every implementation of the port breaks on an
   * upgrade that was supposed to be additive.
   */
  test("a runner that never calls emit still has its events recorded", async () => {
    const scripted = scriptedModel([
      {
        toolCalls: [{ toolCallId: "c1", toolName: "legacy", input: {} }],
      },
      { text: "Done." },
    ]);

    const agent = createAgent({
      model: testModel(scripted.model),
      tools: {
        modelTools: {},
        execute: async (call) => ({
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          output: "ok",
          events: [
            {
              type: "tool-approval-resolved",
              approvalId: "a1",
              decision: "approved",
              decidedBy: "classifier",
            },
          ],
        }),
      },
      now: fixedClock(),
      newId: sequentialIds(),
    });

    const { types, result } = await collect(
      run(agent, { session: createSession("session-1", {}, 0), prompt: "go" }),
    );

    expect(types).toContain("tool-approval-resolved");
    // Once, not twice: both routes out of the runner write the same record.
    expect(result.records.filter((record) => record.type === "approval")).toHaveLength(1);
  });
});

// Through the real registry and file tools: a read behind the write sees what it wrote.
describe("several calls in one step", () => {
  test("reads run as a group, the write alone, and a read after it sees the write", async () => {
    const dir = makeTempDir("wraith-groups-");
    workspaces.push(dir);
    dir.write({ "a.txt": "alpha\n", "b.txt": "beta\n" });

    const registry = await createToolRegistry({
      sources: [builtinToolSource()],
      cwd: dir.path,
      policy: createPermissionPolicy({ mode: "ask", rules: [] }, { cwd: dir.path }),
      approval: async () => "approved",
      newId: sequentialIds(),
    });

    const scripted = scriptedModel([
      {
        toolCalls: [
          { toolCallId: "r1", toolName: "read_file", input: { path: "a.txt" } },
          { toolCallId: "r2", toolName: "read_file", input: { path: "b.txt" } },
          { toolCallId: "w", toolName: "write_file", input: { path: "c.txt", content: "gamma\n" } },
          { toolCallId: "r3", toolName: "read_file", input: { path: "c.txt" } },
        ],
      },
      { text: "Done." },
    ]);

    const agent = createAgent({
      model: testModel(scripted.model),
      tools: registry,
      now: fixedClock(),
      newId: sequentialIds(),
    });

    const { events } = await collect(
      run(agent, { session: createSession("session-1", {}, 0), prompt: "read and write" }),
    );

    const tooling = events
      .filter((event) => event.type === "tool-start" || event.type === "tool-result")
      .map((event) => `${event.type} ${"toolCallId" in event ? event.toolCallId : ""}`);

    // Both reads are started before either answers; the write waits for both,
    // and the last read for the write.
    expect(tooling.slice(0, 2)).toEqual(["tool-start r1", "tool-start r2"]);
    expect(tooling.slice(4)).toEqual([
      "tool-start w",
      "tool-result w",
      "tool-start r3",
      "tool-result r3",
    ]);
    expect(eventsOfType(events, "tool-approval-request").map((event) => event.toolCallId)).toEqual([
      "w",
    ]);

    const secondPrompt = JSON.stringify(scripted.calls[1]);
    expect(secondPrompt).toContain("alpha");
    expect(secondPrompt).toContain("beta");
    expect(secondPrompt).toContain("gamma");
  });
});

/**
 * A stream ends when the process does. Everything below is about the half of a
 * decision that has to outlive it — who decided, on what grounds, at what cost.
 */
describe("what the log remembers about a decision", () => {
  test("records the verdict, its author, its reason and its cost", async () => {
    const result = await writeNote({
      approval: async () => ({
        decision: "approved",
        decidedBy: "classifier",
        reason: "the user asked for this edit",
        usage: { inputTokens: 231, outputTokens: 3, totalTokens: 234 },
      }),
    });

    const approvals = result.result.records.filter((record) => record.type === "approval");
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({
      toolName: "write_file",
      toolCallId: "c1",
      decision: "approved",
      decidedBy: "classifier",
      reason: "the user asked for this edit",
      usage: { inputTokens: 231, outputTokens: 3, totalTokens: 234 },
    });
  });

  /**
   * The bill is the reason this is not cosmetic: a classifier answers on a
   * model of its own, so nothing else in the session ever sees those tokens.
   * "It costs money, so it is off by default" only stays honest while the
   * spending is visible afterwards.
   */
  test("adds what the classifier spent to the session's totals", async () => {
    const result = await writeNote({
      approval: async () => ({
        decision: "approved",
        decidedBy: "classifier",
        usage: { inputTokens: 200, outputTokens: 2 },
      }),
    });

    const withoutJudge = await writeNote();
    const judged = applyRecords(createSession("session-1", {}, 0), result.result.records).usage;
    const plain = applyRecords(
      createSession("session-1", {}, 0),
      withoutJudge.result.records,
    ).usage;

    expect((judged.inputTokens ?? 0) - (plain.inputTokens ?? 0)).toBe(200);
    expect((judged.outputTokens ?? 0) - (plain.outputTokens ?? 0)).toBe(2);
  });

  test("records a refusal with the author it actually had", async () => {
    const result = await writeNote({ withoutHandler: true });

    const approvals = result.result.records.filter((record) => record.type === "approval");
    expect(approvals[0]).toMatchObject({
      decision: "denied",
      decidedBy: "unattended",
      reason: "no approval handler was installed",
    });
  });

  test("writes nothing when the policy never asks", async () => {
    const result = await writeNote({ permissions: { mode: "yolo" } });

    expect(result.result.records.some((record) => record.type === "approval")).toBe(false);
  });
});
