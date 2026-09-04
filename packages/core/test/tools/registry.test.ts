import { describe, expect, test } from "bun:test";
import { sequentialIds } from "@wraith-ai/testing";
import { z } from "zod";
import { AgentError, isAgentError } from "../../src/errors";
import type { ToolRunContext } from "../../src/agent/tools";
import { createPermissionPolicy } from "../../src/permissions/policy";
import type { ApprovalDecision, PermissionPolicyConfig } from "../../src/permissions/types";
import { defineTool, type AgentTool } from "../../src/tools/define";
import { createToolRegistry, type ToolRegistryOptions } from "../../src/tools/registry";
import type { ToolSource } from "../../src/tools/source";

/**
 * L1/L3 — the registry is where a refusal becomes a tool result instead of an
 * exception, so most of these assert on the *outcome* rather than on a throw.
 */

const cwd = "/workspace";

const runContext: ToolRunContext = {
  signal: new AbortController().signal,
  sessionId: "session-1",
  runId: "run-1",
};

const noteTool = defineTool({
  name: "note",
  description: "Write a note.",
  danger: "write",
  inputSchema: z.object({ path: z.string() }),
  resources: (input) => ({ paths: [input.path] }),
  execute: async (input) => ({ wrote: input.path }),
});

const lookTool = defineTool({
  name: "look",
  description: "Look at something.",
  danger: "read",
  inputSchema: z.object({}),
  execute: async () => "looked",
});

function source(id: string, tools: AgentTool[], namespace?: string): ToolSource {
  return { id, ...(namespace === undefined ? {} : { namespace }), list: async () => tools };
}

async function registryWith(
  over: Partial<ToolRegistryOptions> = {},
  permissions: Partial<PermissionPolicyConfig> = {},
) {
  return createToolRegistry({
    sources: [source("builtin", [noteTool, lookTool])],
    cwd,
    policy: createPermissionPolicy({ mode: "ask", rules: [], ...permissions }, { cwd }),
    newId: sequentialIds(),
    ...over,
  });
}

const call = (toolName: string, input: unknown = { path: "src/a.ts" }) => ({
  toolCallId: "c1",
  toolName,
  input,
});

function approvalHandler(decision: ApprovalDecision) {
  const seen: string[] = [];
  return {
    seen,
    handler: async (request: { summary: string }): Promise<ApprovalDecision> => {
      seen.push(request.summary);
      return decision;
    },
  };
}

describe("building a registry", () => {
  test("hands the model schemas and no execute function", async () => {
    const registry = await registryWith();
    expect(Object.keys(registry.modelTools).sort()).toEqual(["look", "note"]);
    expect(Object.keys(registry.modelTools.note as object).sort()).toEqual([
      "description",
      "inputSchema",
    ]);
  });

  test("declares tools in name order, whatever order the sources listed them", async () => {
    // Tool declarations open every request, so they are part of the cached
    // prefix. Insertion order would mean a resumed session sends a different
    // prefix than the live one did and pays full price for it (§5.12).
    const registry = await registryWith({
      sources: [source("builtin", [noteTool, lookTool])],
    });
    const reversed = await registryWith({
      sources: [source("builtin", [lookTool, noteTool])],
    });

    expect(Object.keys(registry.modelTools)).toEqual(["look", "note"]);
    expect(Object.keys(reversed.modelTools)).toEqual(Object.keys(registry.modelTools));
    expect(JSON.stringify(reversed.modelTools)).toBe(JSON.stringify(registry.modelTools));
  });

  test("a source that declares a namespace cannot shadow a builtin", async () => {
    const registry = await registryWith({
      sources: [source("builtin", [noteTool]), source("mcp:files", [noteTool], "mcp:files")],
    });

    expect(registry.entries.map((entry) => entry.name).sort()).toEqual(["mcp__files__note", "note"]);
  });

  test("a host's own source keeps its plain names", async () => {
    const registry = await registryWith({
      sources: [source("builtin", [lookTool]), source("mine", [noteTool])],
    });

    expect(registry.entries.map((entry) => entry.name).sort()).toEqual(["look", "note"]);
  });

  test("two sources claiming the same name is a configuration error", async () => {
    const attempt = registryWith({
      sources: [source("builtin", [noteTool]), source("builtin", [noteTool])],
    });

    await expect(attempt).rejects.toThrow(/both provide/);
  });

  test("deny hides a tool from the model entirely", async () => {
    const registry = await registryWith({ deny: ["note"] });
    expect(Object.keys(registry.modelTools)).toEqual(["look"]);
  });

  test("an allow list makes everything else invisible", async () => {
    const registry = await registryWith({ allow: ["look*"] });
    expect(Object.keys(registry.modelTools)).toEqual(["look"]);
  });

  test("closes its sources", async () => {
    let closed = false;
    const registry = await registryWith({
      sources: [{ id: "builtin", list: async () => [lookTool], close: async () => void (closed = true) }],
    });

    await registry.close();
    expect(closed).toBe(true);
  });
});

describe("a call the registry cannot run", () => {
  test("an unknown tool comes back as a result, listing what exists", async () => {
    const registry = await registryWith();
    const outcome = await registry.execute(call("nope"), runContext);

    expect(outcome.error?.code).toBe("tool/not-found");
    expect(outcome.error?.message).toContain("look");
  });

  test("input that does not fit the schema comes back as a result", async () => {
    const registry = await registryWith();
    const outcome = await registry.execute(call("note", { path: 7 }), runContext);

    expect(outcome.error?.code).toBe("tool/invalid-input");
    expect(outcome.output).toBeUndefined();
  });
});

describe("the policy decides", () => {
  test("allow runs the tool", async () => {
    const registry = await registryWith({}, { mode: "yolo" });
    const outcome = await registry.execute(call("note"), runContext);

    expect(outcome.output).toEqual({ wrote: "src/a.ts" });
    expect(outcome.events).toBeUndefined();
  });

  test("deny never reaches the tool, and tells the model not to retry", async () => {
    const registry = await registryWith({}, { mode: "deny" });
    const outcome = await registry.execute(call("note"), runContext);

    expect(outcome.error?.code).toBe("tool/denied");
    expect(outcome.error?.message).toContain("Do not retry");
  });

  test("a path rule stops a write outside its scope", async () => {
    const registry = await registryWith(
      {},
      { mode: "yolo", rules: [{ tool: "note", path: ".git/**", decision: "deny" }] },
    );

    expect((await registry.execute(call("note"), runContext)).output).toBeDefined();
    expect(
      (await registry.execute(call("note", { path: ".git/config" }), runContext)).error?.code,
    ).toBe("tool/denied");
  });
});

describe("an approval", () => {
  test("is recorded as two events and then the tool runs", async () => {
    const approval = approvalHandler("approved");
    const registry = await registryWith({ approval: approval.handler });

    const outcome = await registry.execute(call("note"), runContext);

    expect(outcome.events?.map((event) => event.type)).toEqual([
      "tool-approval-request",
      "tool-approval-resolved",
    ]);
    expect(outcome.output).toEqual({ wrote: "src/a.ts" });
    // The line the transcript shows, built by the same rule, so the question
    // and the record of it cannot read differently (§8.1).
    expect(approval.seen).toEqual(["note(src/a.ts)"]);
  });

  test("refused, it becomes a tool result and the run goes on", async () => {
    const approval = approvalHandler("denied");
    const registry = await registryWith({ approval: approval.handler });

    const outcome = await registry.execute(call("note"), runContext);

    expect(outcome.error?.code).toBe("tool/denied");
    expect(outcome.events?.map((event) => event.type)).toEqual([
      "tool-approval-request",
      "tool-approval-resolved",
    ]);
  });

  test("is refused when nobody can be asked", async () => {
    const registry = await registryWith();
    const outcome = await registry.execute(call("note"), runContext);

    expect(outcome.error?.code).toBe("tool/denied");
  });

  test("a bare decision is recorded as the user's", async () => {
    const approval = approvalHandler("approved");
    const registry = await registryWith({ approval: approval.handler });

    const outcome = await registry.execute(call("note"), runContext);
    const resolved = outcome.events?.find((event) => event.type === "tool-approval-resolved");

    expect(resolved).toMatchObject({ decision: "approved", decidedBy: "user" });
  });

  test("a handler that says why puts it in the event and in the model's error", async () => {
    const registry = await registryWith({
      approval: async () => ({
        decision: "denied" as const,
        decidedBy: "classifier" as const,
        reason: "writes outside the task the user described",
      }),
    });

    const outcome = await registry.execute(call("note"), runContext);
    const resolved = outcome.events?.find((event) => event.type === "tool-approval-resolved");

    expect(resolved).toMatchObject({
      decision: "denied",
      decidedBy: "classifier",
      reason: "writes outside the task the user described",
    });
    expect(outcome.error?.details).toMatchObject({ decidedBy: "classifier" });
    expect(outcome.error?.message).toContain("writes outside the task");
  });

  /**
   * Silence is not a verdict. A handler that could not decide has decided
   * nothing, so it is refused the way an absent handler is — and the message
   * says as much, rather than blaming a user who was never asked (§5.13).
   */
  test("a handler that answers with nothing is treated as nobody having answered", async () => {
    const registry = await registryWith({ approval: async () => undefined });

    const outcome = await registry.execute(call("note"), runContext);
    const resolved = outcome.events?.find((event) => event.type === "tool-approval-resolved");

    expect(resolved).toMatchObject({ decision: "denied", decidedBy: "unattended" });
    expect(outcome.error?.message).not.toContain("The user denied");
    expect(resolved).toMatchObject({ reason: "the approval handler did not answer" });
  });

  test("what deciding cost travels with the decision", async () => {
    const registry = await registryWith({
      approval: async () => ({
        decision: "approved" as const,
        decidedBy: "classifier" as const,
        usage: { inputTokens: 900, outputTokens: 2 },
      }),
    });

    const outcome = await registry.execute(call("note"), runContext);
    const resolved = outcome.events?.find((event) => event.type === "tool-approval-resolved");

    expect(resolved).toMatchObject({ usage: { inputTokens: 900, outputTokens: 2 } });
  });

  /**
   * Without this the classifier judges a command with no conversation around
   * it, which is the one thing the design says cannot be done.
   */
  test("the handler is given the conversation the call came from", async () => {
    const seen: unknown[] = [];
    const registry = await registryWith({
      approval: async (_request, context) => {
        seen.push(context.messages);
        return "approved" as const;
      },
    });

    const messages = [{ role: "user" as const, content: "write the file" }];
    await registry.execute(call("note"), { ...runContext, messages });

    expect(seen).toEqual([messages]);
  });

  test("a runner given no conversation hands over an empty one, not undefined", async () => {
    const seen: unknown[] = [];
    const registry = await registryWith({
      approval: async (_request, context) => {
        seen.push(context.messages);
        return "approved" as const;
      },
    });

    await registry.execute(call("note"), runContext);

    expect(seen).toEqual([[]]);
  });

  /**
   * The distinction the model has to be able to draw: "nobody was there" is
   * worth reporting back to the user, "the user said no" is not.
   */
  test("with nobody to ask, the refusal does not claim a user said no", async () => {
    const registry = await registryWith();

    const outcome = await registry.execute(call("note"), runContext);
    const resolved = outcome.events?.find((event) => event.type === "tool-approval-resolved");

    expect(resolved).toMatchObject({ decision: "denied", decidedBy: "unattended" });
    expect(outcome.error?.message).toContain("nobody to ask");
    expect(outcome.error?.message).not.toContain("The user denied");
  });

  test("is not asked for at all when the policy allows outright", async () => {
    const approval = approvalHandler("approved");
    const registry = await registryWith({ approval: approval.handler });

    await registry.execute(call("look", {}), runContext);
    expect(approval.seen).toEqual([]);
  });
});

describe("running the tool", () => {
  test("an AgentError keeps its code on the way to the model", async () => {
    const failing = defineTool({
      name: "failing",
      description: "Always fails.",
      danger: "read",
      inputSchema: z.object({}),
      execute: async () => {
        throw new AgentError("tool/too-large", "way too big");
      },
    });

    const registry = await registryWith({ sources: [source("builtin", [failing])] });
    const outcome = await registry.execute(call("failing", {}), runContext);

    expect(outcome.error?.code).toBe("tool/too-large");
    expect(outcome.error?.message).toBe("way too big");
  });

  test("an unexpected throw is still only a tool result", async () => {
    const exploding = defineTool({
      name: "exploding",
      description: "Throws something raw.",
      danger: "read",
      inputSchema: z.object({}),
      execute: async () => {
        throw new TypeError("undefined is not a function");
      },
    });

    const registry = await registryWith({ sources: [source("builtin", [exploding])] });
    const outcome = await registry.execute(call("exploding", {}), runContext);

    expect(outcome.error?.code).toBe("unknown");
  });

  test("a tool that never finishes is cut off by the timeout", async () => {
    const hanging = defineTool({
      name: "hanging",
      description: "Never returns.",
      danger: "read",
      inputSchema: z.object({}),
      execute: () => new Promise(() => {}),
    });

    const registry = await registryWith({
      sources: [source("builtin", [hanging])],
      timeoutMs: 50,
    });
    const outcome = await registry.execute(call("hanging", {}), runContext);

    expect(outcome.error?.code).toBe("tool/timeout");
  });

  test("gets the run identity and the workspace in its context", async () => {
    let seen: { cwd: string; sessionId: string; runId: string } | undefined;
    const spy = defineTool({
      name: "spy",
      description: "Reports its context.",
      danger: "read",
      inputSchema: z.object({}),
      execute: async (_input, context) => {
        seen = { cwd: context.cwd, sessionId: context.sessionId, runId: context.runId };
        return null;
      },
    });

    const registry = await registryWith({ sources: [source("builtin", [spy])] });
    await registry.execute(call("spy", {}), runContext);

    expect(seen).toEqual({ cwd, sessionId: "session-1", runId: "run-1" });
  });

  test("an already-cancelled run does not start the tool", async () => {
    const controller = new AbortController();
    controller.abort();

    const registry = await registryWith();
    const outcome = await registry.execute(call("look", {}), {
      ...runContext,
      signal: controller.signal,
    });

    expect(outcome.error?.code).toBe("run/aborted");
  });
});

describe("error codes", () => {
  test("are all AgentError codes, never raw strings", async () => {
    const registry = await registryWith();
    const outcome = await registry.execute(call("nope"), runContext);
    expect(isAgentError(new AgentError("tool/not-found", "x"))).toBe(true);
    expect(outcome.error?.code.startsWith("tool/")).toBe(true);
  });
});
