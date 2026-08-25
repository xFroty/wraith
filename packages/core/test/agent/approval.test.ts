import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import {
  collect,
  eventsOfType,
  fixedClock,
  makeTempDir,
  scriptedModel,
  sequentialIds,
  type TempDir,
} from "@wraith-ai/testing";
import { createAgent } from "../../src/agent/agent";
import { run } from "../../src/agent/loop";
import { createPermissionPolicy } from "../../src/permissions/policy";
import type { ApprovalDecision, PermissionPolicyConfig } from "../../src/permissions/types";
import { createSession } from "../../src/session/session";
import { builtinToolSource } from "../../src/tools/builtin";
import { createToolRegistry } from "../../src/tools/registry";

/**
 * L2 — the milestone's real subject: a scripted model, the real registry and
 * the real file tools, asserting on the event stream.
 *
 * The scenarios are the mandatory ones from §10: approval, refusal, auto, deny,
 * a path rule stopping a write, and — the one that matters most — a refusal
 * reaching the model as a tool result so the run carries on.
 */

let workspace: TempDir | undefined;

afterEach(() => {
  workspace?.cleanup();
  workspace = undefined;
});

interface Scenario {
  permissions?: Partial<PermissionPolicyConfig>;
  decision?: ApprovalDecision;
  /** Omit the handler entirely, as a head-less host would. */
  withoutHandler?: boolean;
}

async function writeNote(scenario: Scenario = {}) {
  const dir = makeTempDir("wraith-approval-");
  workspace = dir;
  dir.write({ "notes.txt": "before\n" });

  const asked: string[] = [];
  const handler = async (request: { summary: string }): Promise<ApprovalDecision> => {
    asked.push(request.summary);
    return scenario.decision ?? "approved";
  };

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
    model: scripted.model as never,
    modelId: "vendor/model",
    providerName: "stub",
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
      "text-delta",
      "tool-call",
      "step-finish",
      "tool-approval-request",
      "tool-approval-resolved",
      "tool-result",
      "step-start",
      "text-delta",
      "step-finish",
      "run-finish",
    ]);

    expect(result.asked).toEqual(["write notes.txt (6 bytes)"]);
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
      "text-delta",
      "tool-call",
      "step-finish",
      "tool-approval-request",
      "tool-approval-resolved",
      "tool-error",
      "step-start",
      "text-delta",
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
    workspace = dir;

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
      model: scripted.model as never,
      modelId: "vendor/model",
      providerName: "stub",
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
