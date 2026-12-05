import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sequentialIds } from "@wraith-ai/testing";
import { z } from "zod";
import { createInbox } from "../../src/agent/inbox";
import { AgentError, isAgentError } from "../../src/errors";
import type { ToolRunContext } from "../../src/agent/tools";
import { createPermissionPolicy } from "../../src/permissions/policy";
import type {
  ApprovalDecision,
  ApprovalRequest,
  PermissionPolicy,
  PermissionPolicyConfig,
  PermissionRule,
} from "../../src/permissions/types";
import { defineTool, type AgentTool, type ToolContext } from "../../src/tools/define";
import { createToolRegistry, type ToolRegistryOptions } from "../../src/tools/registry";
import type { ToolSource } from "../../src/tools/source";
import { createTaskRegistry } from "../../src/tools/tasks";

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
    tools: [source("builtin", [noteTool, lookTool])],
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
    // prefix than the live one did and pays full price for it.
    const registry = await registryWith({
      tools: [source("builtin", [noteTool, lookTool])],
    });
    const reversed = await registryWith({
      tools: [source("builtin", [lookTool, noteTool])],
    });

    expect(Object.keys(registry.modelTools)).toEqual(["look", "note"]);
    expect(Object.keys(reversed.modelTools)).toEqual(Object.keys(registry.modelTools));
    expect(JSON.stringify(reversed.modelTools)).toBe(JSON.stringify(registry.modelTools));
  });

  test("a source that declares a namespace cannot shadow a builtin", async () => {
    const registry = await registryWith({
      tools: [source("builtin", [noteTool]), source("mcp:files", [noteTool], "mcp:files")],
    });

    expect(registry.entries.map((entry) => entry.name).sort()).toEqual(["mcp__files__note", "note"]);
  });

  test("a host's own source keeps its plain names", async () => {
    const registry = await registryWith({
      tools: [source("builtin", [lookTool]), source("mine", [noteTool])],
    });

    expect(registry.entries.map((entry) => entry.name).sort()).toEqual(["look", "note"]);
  });

  test("two sources claiming the same name is a configuration error", async () => {
    const attempt = registryWith({
      tools: [source("builtin", [noteTool]), source("builtin", [noteTool])],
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

  test("takes tools one by one beside sources, under their own names and the same rules", async () => {
    const registry = await registryWith(
      { tools: [source("builtin", [lookTool]), noteTool] },
      { rules: [{ tool: "note", decision: "deny" }] },
    );

    expect(registry.entries.map((entry) => [entry.name, entry.sourceId]).sort()).toEqual([
      ["look", "builtin"],
      ["note", "tools"],
    ]);
    const outcome = await registry.execute(call("note"), runContext);
    expect(outcome.error?.code).toBe("tool/denied");
    expect(outcome.output).toBeUndefined();
  });

  test("a tool given by itself still clashes with a source's tool of the same name", async () => {
    const attempt = registryWith({ tools: [source("builtin", [noteTool]), noteTool] });
    await expect(attempt).rejects.toThrow(/both provide "note" \("builtin" and "tools"\)/);
  });

  test("closes its sources", async () => {
    let closed = false;
    const registry = await registryWith({
      tools: [{ id: "builtin", list: async () => [lookTool], close: async () => void (closed = true) }],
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
    // and the record of it cannot read differently.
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

  /**
   * The handler has to be able to tell "somebody wrote that a person decides
   * this" from the policy's own default, or a model answers both.
   */
  test("the question says which rule asked it, and nothing when none did", async () => {
    const rules: (PermissionRule | undefined)[] = [];
    const remember = async (request: ApprovalRequest): Promise<ApprovalDecision> => {
      rules.push(request.rule);
      return "approved";
    };

    const byDefault = await registryWith({ approval: remember });
    await byDefault.execute(call("note"), runContext);

    const asked: PermissionRule = { tool: "note", decision: "ask" };
    const byRule = await registryWith({ approval: remember }, { rules: [asked] });
    await byRule.execute(call("note"), runContext);

    expect(rules).toEqual([undefined, asked]);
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
   * says as much, rather than blaming a user who was never asked.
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
  /** The registry is the only way a host's roots reach a tool. */
  test("the roots a host opened travel in the tool's context", async () => {
    const telling = defineTool({
      name: "telling",
      description: "Reports the roots it was given.",
      danger: "read",
      inputSchema: z.object({}),
      execute: async (_input, context) => ({ roots: context.roots ?? "none" }),
    });
    const roots = [{ path: "/tmp/scratch", access: "write" as const }];
    const tools = [source("builtin", [telling])];

    const opened = await registryWith({ tools, roots });
    expect((await opened.execute(call("telling", {}), runContext)).output).toEqual({ roots });

    const closed = await registryWith({ tools });
    expect((await closed.execute(call("telling", {}), runContext)).output).toEqual({ roots: "none" });
  });

  test("so does the directory for results too big to return", async () => {
    const telling = defineTool({
      name: "telling",
      description: "Reports where it would keep a big result.",
      danger: "read",
      inputSchema: z.object({}),
      execute: async (_input, context) => ({ resultsDir: context.resultsDir ?? "none" }),
    });
    const tools = [source("builtin", [telling])];
    const resultsDir = "/data/session-1/tool-results";

    const keeping = await registryWith({
      tools,
      roots: [{ path: resultsDir, access: "read" }],
      resultsDir,
    });
    expect((await keeping.execute(call("telling", {}), runContext)).output).toEqual({ resultsDir });

    const cutting = await registryWith({ tools });
    expect((await cutting.execute(call("telling", {}), runContext)).output).toEqual({
      resultsDir: "none",
    });
  });

  /**
   * The one mismatch that would look like it works: files get saved, the model
   * is handed their path, and every attempt to read one is refused.
   */
  test("a results directory no tool could read back is refused when the registry is built", async () => {
    const failure = await registryWith({ resultsDir: "/data/session-1/tool-results" }).catch(
      (error: unknown) => error,
    );
    expect(isAgentError(failure) && failure.code).toBe("config/invalid");

    // Inside the workspace is readable too, so it is fine without a root.
    await expect(registryWith({ resultsDir: "/workspace/.results" })).resolves.toBeDefined();
  });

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

    const registry = await registryWith({ tools: [source("builtin", [failing])] });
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

    const registry = await registryWith({ tools: [source("builtin", [exploding])] });
    const outcome = await registry.execute(call("exploding", {}), runContext);

    expect(outcome.error?.code).toBe("unknown");
  });

  test("a tool that ignores its signal still lets a cancelled run go", async () => {
    const hanging = defineTool({
      name: "hanging",
      description: "Never returns.",
      danger: "read",
      inputSchema: z.object({}),
      execute: () => new Promise(() => {}),
    });

    const controller = new AbortController();
    const registry = await registryWith({ tools: [source("builtin", [hanging])] });
    setTimeout(() => controller.abort(), 20);
    const outcome = await registry.execute(call("hanging", {}), {
      ...runContext,
      signal: controller.signal,
    });

    expect(outcome.error?.code).toBe("run/aborted");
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

    const registry = await registryWith({ tools: [source("builtin", [spy])] });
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

/**
 * A diff is for the screen: it travels beside `output` in the outcome and the
 * approval request, cut to what changed, and never inside `output`.
 */
describe("what a write changes", () => {
  const before = `${Array.from({ length: 20 }, (_, index) => `line ${String(index + 1)}`).join("\n")}\n`;
  const after = before.replace("line 10\n", "line ten\n");

  const editTool = defineTool({
    name: "edit",
    description: "Edits.",
    danger: "write",
    inputSchema: z.object({ path: z.string() }),
    resources: (input) => ({ paths: [input.path] }),
    preview: async (input) => ({ path: input.path, before, after }),
    execute: async (input, context) => {
      context.showChange({ path: input.path, before, after });
      return { edited: input.path };
    },
  });

  test("the approval request carries the would-be change, cut to the region", async () => {
    const requests: unknown[] = [];
    const registry = await registryWith({
      tools: [source("builtin", [editTool])],
      approval: async (request) => {
        requests.push(request.change);
        return "approved";
      },
    });

    const outcome = await registry.execute(call("edit"), runContext);

    expect(requests[0]).toMatchObject({ path: "src/a.ts", startLine: 7 });
    const asked = outcome.events?.find((event) => event.type === "tool-approval-request");
    expect(asked).toMatchObject({ change: { startLine: 7 } });
  });

  test("the outcome carries what the write did, and the output does not", async () => {
    const registry = await registryWith({
      tools: [source("builtin", [editTool])],
      approval: async () => "approved",
    });

    const outcome = await registry.execute(call("edit"), runContext);

    expect(outcome.change).toMatchObject({ path: "src/a.ts", startLine: 7 });
    expect(outcome.change?.after).toContain("line ten");
    expect(outcome.output).toEqual({ edited: "src/a.ts" });
  });

  test("a preview that fails costs the card its diff, never the call", async () => {
    const brittle = defineTool({
      ...{ name: "brittle", description: "Fails to preview.", danger: "write" as const },
      inputSchema: z.object({ path: z.string() }),
      preview: async () => {
        throw new Error("cannot read");
      },
      execute: async () => "done",
    });
    const requests: unknown[] = [];
    const registry = await registryWith({
      tools: [source("builtin", [brittle])],
      approval: async (request) => {
        requests.push(request);
        return "approved";
      },
    });

    const outcome = await registry.execute(call("brittle"), runContext);

    expect(outcome.output).toBe("done");
    expect(requests[0]).not.toHaveProperty("change");
  });
});

describe("preflight", () => {
  test("a read the policy allows may run beside others", async () => {
    const registry = await registryWith();
    expect(registry.preflight(call("look", {}))).toBe("parallel");
  });

  test("a write runs alone even when nobody would be asked about it", async () => {
    // Two edits of one file in one message are two read-modify-writes the model
    // meant in order.
    const registry = await registryWith({}, { mode: "yolo" });
    expect(registry.preflight(call("note"))).toBe("serial");
  });

  test("a tool's own word on running alongside beats its danger level", async () => {
    const together = defineTool({
      name: "together",
      description: "Runs anything, safely in parallel.",
      danger: "exec",
      parallel: true,
      inputSchema: z.object({}),
      execute: async () => "ran",
    });
    const alone = defineTool({
      name: "alone",
      description: "Reads, but never beside another call.",
      danger: "read",
      parallel: false,
      inputSchema: z.object({}),
      execute: async () => "read",
    });
    const registry = await registryWith({ tools: [source("builtin", [together, alone])] }, { mode: "yolo" });

    expect(registry.preflight(call("together", {}))).toBe("parallel");
    expect(registry.preflight(call("alone", {}))).toBe("serial");
  });

  test("the flag never skips the question", async () => {
    const together = defineTool({
      name: "together",
      description: "Runs anything, safely in parallel.",
      danger: "exec",
      parallel: true,
      inputSchema: z.object({}),
      execute: async () => "ran",
    });
    const registry = await registryWith({ tools: [source("builtin", [together])] });

    expect(registry.preflight(call("together", {}))).toBe("serial");
  });

  test("a read somebody has to be asked about runs alone", async () => {
    const registry = await registryWith({}, { rules: [{ tool: "look", decision: "ask" }] });
    expect(registry.preflight(call("look", {}))).toBe("serial");
  });

  test("anything it cannot vouch for runs alone", async () => {
    const registry = await registryWith();
    const denying = await registryWith({}, { mode: "deny" });

    expect(registry.preflight(call("nope", {}))).toBe("serial");
    expect(registry.preflight(call("note", { path: 42 }))).toBe("serial");
    expect(denying.preflight(call("look", {}))).toBe("serial");
  });

  test("asks nobody and runs nothing", async () => {
    let ran = 0;
    const counted = defineTool({
      name: "count",
      description: "Count.",
      danger: "read",
      inputSchema: z.object({}),
      execute: async () => {
        ran += 1;
        return ran;
      },
    });
    const approval = approvalHandler("approved");
    const registry = await registryWith({
      tools: [source("builtin", [counted, noteTool])],
      approval: approval.handler,
    });

    registry.preflight(call("count", {}));
    registry.preflight(call("note"));

    expect(ran).toBe(0);
    expect(approval.seen).toEqual([]);
  });

  // The policy changes its mind between the two questions, as a Shift+Tab mid-turn does.
  test("is only a hint: execute asks the policy again", async () => {
    let asked = 0;
    const policy: PermissionPolicy = {
      decide: () => {
        asked += 1;
        return asked === 1
          ? { decision: "allow", reason: "first look" }
          : { decision: "ask", reason: "second look" };
      },
    };
    const approval = approvalHandler("denied");
    const registry = await registryWith({ policy, approval: approval.handler });

    expect(registry.preflight(call("look", {}))).toBe("parallel");
    const outcome = await registry.execute(call("look", {}), runContext);

    expect(approval.seen).toHaveLength(1);
    expect(outcome.error?.code).toBe("tool/denied");
  });
});

describe("approvals asked by calls running at once", () => {
  /** Lets every pending promise callback run, so the next assertion sees the result. */
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  test("come one at a time, each question after the previous answer", async () => {
    let open = 0;
    let most = 0;
    const answers: (() => void)[] = [];
    const registry = await registryWith({
      approval: async () => {
        open += 1;
        most = Math.max(most, open);
        await new Promise<void>((resolve) => answers.push(resolve));
        open -= 1;
        return "approved";
      },
    });

    const published: string[] = [];
    const context = (id: string): ToolRunContext => ({
      ...runContext,
      emit: (payload) => published.push(`${id} ${payload.type}`),
    });

    const first = registry.execute({ ...call("note", { path: "a" }), toolCallId: "c1" }, context("c1"));
    const second = registry.execute({ ...call("note", { path: "b" }), toolCallId: "c2" }, context("c2"));

    await settle();
    // The TUI keeps one card: a second question now would overwrite the first.
    expect(published).toEqual(["c1 tool-approval-request"]);

    answers[0]?.();
    await settle();
    answers[1]?.();
    await Promise.all([first, second]);

    expect(most).toBe(1);
    expect(published).toEqual([
      "c1 tool-approval-request",
      "c1 tool-approval-resolved",
      "c2 tool-approval-request",
      "c2 tool-approval-resolved",
    ]);
  });

  test("a call whose turn comes after the run was cancelled asks nobody", async () => {
    const controller = new AbortController();
    const asked: string[] = [];
    let answer = (): void => undefined;
    const registry = await registryWith({
      approval: async (request) => {
        asked.push(request.summary);
        await new Promise<void>((resolve) => {
          answer = resolve;
        });
        return "approved";
      },
    });
    const context: ToolRunContext = { ...runContext, signal: controller.signal };

    const first = registry.execute({ ...call("note", { path: "a" }), toolCallId: "c1" }, context);
    const second = registry.execute({ ...call("note", { path: "b" }), toolCallId: "c2" }, context);
    await settle();

    controller.abort();
    answer();
    const outcomes = await Promise.all([first, second]);

    expect(asked).toEqual(["note(a)"]);
    expect(outcomes.map((outcome) => outcome.error?.code)).toEqual(["run/aborted", "run/aborted"]);
  });
});

/**
 * Deferring is the registry's doing, not the tool's: the tool below is an
 * ordinary `execute` whose promise the test settles when it chooses.
 */
describe("a call that may run in the background", () => {
  function slowTool(over: Partial<Parameters<typeof defineTool<{ environment: string }, unknown>>[0]> = {}) {
    let finish!: (output: unknown) => void;
    let fail!: (error: unknown) => void;
    const work = new Promise<unknown>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    const seen: { input?: unknown; context?: ToolContext } = {};
    const tool = defineTool({
      name: "deploy",
      description: "Deploy to an environment.",
      danger: "safe",
      inputSchema: z.object({ environment: z.string() }),
      describe: (input) => input.environment,
      background: true,
      execute: (input, context) => {
        seen.input = input;
        seen.context = context;
        return work;
      },
      ...over,
    });
    return { tool, seen, finish, fail };
  }

  function background(graceMs = 20) {
    const inbox = createInbox();
    const tasks = createTaskRegistry({
      dir: join(tmpdir(), "wraith-registry-tasks-never-written"),
      inbox,
      graceMs,
      newId: sequentialIds(),
    });
    return { inbox, tasks };
  }

  const shapeOf = (registry: { modelTools: Record<string, unknown> }, name: string): string[] =>
    Object.keys((registry.modelTools[name] as { inputSchema: z.ZodObject }).inputSchema.shape);

  const deployCall = (extra: Record<string, unknown> = {}) =>
    call("deploy", { environment: "staging", ...extra });

  test("without a task registry the model is offered nothing new", async () => {
    const { tool } = slowTool();
    const registry = await registryWith({ tools: [source("builtin", [tool])] });

    expect(shapeOf(registry, "deploy")).toEqual(["environment"]);
    expect(registry.entries.map((entry) => entry.name)).toEqual(["deploy"]);
  });

  test("with one, the model sees the flag and a way to stop a task; the tool itself is untouched", async () => {
    const { tool } = slowTool();
    const { tasks } = background();
    const registry = await registryWith({ tools: [source("builtin", [tool, lookTool])], tasks });
    const shown = registry.modelTools.deploy as { description: string };

    expect(shapeOf(registry, "deploy")).toEqual(["environment", "run_in_background"]);
    expect(shown.description).toStartWith("Deploy to an environment.");
    expect(shown.description).toContain("run_in_background");
    // A tool that did not allow it is shown as it always was.
    expect(shapeOf(registry, "look")).toEqual([]);
    expect(registry.entries.find((entry) => entry.name === "task_stop")?.sourceId).toBe("tasks");
    expect(Object.keys((tool.inputSchema as z.ZodObject).shape)).toEqual(["environment"]);
  });

  test("the tool to stop tasks can be hidden like any other", async () => {
    const { tasks } = background();
    const registry = await registryWith({ tasks, deny: ["task_stop"] });
    expect(Object.keys(registry.modelTools)).not.toContain("task_stop");
  });

  test("a tool that allows deferring needs a schema the flag can be added to", async () => {
    const loose = defineTool({
      name: "loose",
      description: "Takes anything.",
      danger: "safe",
      inputSchema: z.record(z.string(), z.unknown()),
      background: true,
      execute: async () => null,
    });
    const { tasks } = background();

    const failure = await registryWith({ tools: [source("builtin", [loose])], tasks }).catch(
      (error: unknown) => error,
    );
    expect(isAgentError(failure) && failure.code).toBe("config/invalid");
  });

  test("asked into the background, a call that ends at once is an ordinary result and no task", async () => {
    const { tool, seen, finish } = slowTool();
    const { inbox, tasks } = background();
    const registry = await registryWith({ tools: [source("builtin", [tool])], tasks });

    const running = registry.execute(deployCall({ run_in_background: true }), runContext);
    finish({ deployed: "staging" });
    const outcome = await running;

    expect(outcome.output).toEqual({ deployed: "staging" });
    // The flag is the registry's: the tool is handed its own input and nothing else.
    expect(seen.input).toEqual({ environment: "staging" });
    expect(tasks.list()).toEqual([]);
    expect(inbox.take()).toEqual([]);
  });

  test("one that runs on is answered with `running`, and its ending arrives through the inbox", async () => {
    const { tool, finish } = slowTool();
    const { inbox, tasks } = background();
    const registry = await registryWith({ tools: [source("builtin", [tool])], tasks });

    const outcome = await registry.execute(deployCall({ run_in_background: true }), runContext);

    expect(outcome.output).toEqual({
      status: "running",
      taskId: "task-1",
      notice:
        "Running in the background as task-1. You will be told when it ends, so do not sleep or poll for that. If nothing else is left to do until then, call task_wait. Stop it with task_stop.",
    });
    expect(inbox.take()).toMatchObject([
      { state: "started", id: "task-1", label: "deploy(staging)", toolName: "deploy", toolCallId: "c1" },
    ]);

    finish({ deployed: "staging" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(inbox.wakes()).toBe(true);
    expect(inbox.take()).toMatchObject([{ state: "finished", output: { deployed: "staging" } }]);
  });

  test("a failure while the registry still waits is an ordinary tool error", async () => {
    const { tool, fail } = slowTool();
    const { inbox, tasks } = background();
    const registry = await registryWith({ tools: [source("builtin", [tool])], tasks });

    const running = registry.execute(deployCall({ run_in_background: true }), runContext);
    fail(new AgentError("tool/failed", "no such environment"));
    const outcome = await running;

    expect(outcome.error?.code).toBe("tool/failed");
    expect(tasks.list()).toEqual([]);
    expect(inbox.take()).toEqual([]);
  });

  test("a foreground call past the wait its tool declared is moved, and told so", async () => {
    const { tool } = slowTool({ background: { moveAfterMs: () => 30 } });
    const { inbox, tasks } = background(5_000);
    const registry = await registryWith({ tools: [source("builtin", [tool])], tasks });

    const outcome = await registry.execute(deployCall(), runContext);

    expect(outcome.output).toMatchObject({ status: "running", taskId: "task-1" });
    expect((outcome.output as { notice: string }).notice).toStartWith(
      "It did not finish in 30 ms and was moved to the background as task-1.",
    );
    expect(inbox.take()).toMatchObject([{ state: "started" }]);
  });

  test("a foreground call whose tool declared no wait is never moved", async () => {
    const { tool, finish } = slowTool();
    const { tasks } = background(10);
    const registry = await registryWith({ tools: [source("builtin", [tool])], tasks });

    const running = registry.execute(deployCall(), runContext);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(tasks.list()).toEqual([]);

    finish("done");
    expect((await running).output).toBe("done");
  });

  test("cancelling the turn stops a call still in the foreground, through the task's own signal", async () => {
    const { tool, seen } = slowTool();
    const { inbox, tasks } = background(5_000);
    const controller = new AbortController();
    const registry = await registryWith({ tools: [source("builtin", [tool])], tasks });

    const running = registry.execute(deployCall({ run_in_background: true }), {
      ...runContext,
      signal: controller.signal,
    });
    controller.abort();
    const outcome = await running;

    expect(outcome.error?.code).toBe("run/aborted");
    expect(seen.context?.signal.aborted).toBe(true);
    // Not the turn's signal: that one is cut loose the moment the call is deferred.
    expect(seen.context?.signal).not.toBe(controller.signal);
    expect(inbox.take()).toEqual([]);
    expect(tasks.list()).toEqual([]);
  });

  test("cancelling the turn leaves a call in the background alone; stopping it is said by who did", async () => {
    const { tool, seen } = slowTool();
    const { inbox, tasks } = background();
    const controller = new AbortController();
    const registry = await registryWith({ tools: [source("builtin", [tool])], tasks });

    await registry.execute(deployCall({ run_in_background: true }), {
      ...runContext,
      signal: controller.signal,
    });
    controller.abort();
    inbox.take();

    expect(seen.context?.signal.aborted).toBe(false);
    expect(seen.context?.task?.background).toBe(true);
    expect(tasks.list().map((entry) => entry.status)).toEqual(["running"]);

    const stopped = await registry.execute(call("task_stop", { task_id: "task-1" }), runContext);

    expect(stopped.output).toEqual({ taskId: "task-1", stopped: true });
    expect(seen.context?.signal.aborted).toBe(true);
    expect(inbox.take()).toMatchObject([{ state: "stopped", by: "model" }]);
  });

  test("the question about such a call says it will keep running; the task's own label does not", async () => {
    const { tool, finish } = slowTool({ danger: "exec" });
    const { tasks } = background();
    const asked: ApprovalRequest[] = [];
    const registry = await registryWith({
      tools: [source("builtin", [tool])],
      tasks,
      approval: async (request) => {
        asked.push(request);
        return "approved";
      },
    });

    await registry.execute(deployCall({ run_in_background: true }), runContext);

    expect(asked[0]?.summary).toBe("deploy(staging, in the background)");
    expect(asked[0]?.input).toEqual({ environment: "staging", run_in_background: true });
    // Everything in `/tasks` runs in the background; saying so there is noise.
    expect(tasks.list()[0]?.label).toBe("deploy(staging)");
    finish("done");
  });

  test("a tool with a field of that name of its own keeps it", async () => {
    let seen: unknown;
    const own = defineTool({
      name: "own",
      description: "Has its own idea of a background.",
      danger: "safe",
      inputSchema: z.object({ run_in_background: z.boolean() }),
      execute: async (input) => {
        seen = input;
        return null;
      },
    });
    const { tasks } = background();
    const registry = await registryWith({ tools: [source("builtin", [own])], tasks });

    await registry.execute(call("own", { run_in_background: true }), runContext);

    expect(seen).toEqual({ run_in_background: true });
    expect(tasks.list()).toEqual([]);
  });

  test("with no task registry, a tool that allows deferring runs the way every tool does", async () => {
    const { tool, seen, finish } = slowTool({ background: { moveAfterMs: () => 10 } });
    const registry = await registryWith({ tools: [source("builtin", [tool])] });

    const running = registry.execute(deployCall(), runContext);
    await new Promise((resolve) => setTimeout(resolve, 40));
    finish("done");

    expect((await running).output).toBe("done");
    expect(seen.context?.task).toBeUndefined();
    expect(seen.context?.signal).toBe(runContext.signal);
  });
});

/** Work that takes minutes by nature: the model is not asked whether to wait for it. */
describe("a tool that always runs in the background", () => {
  function longTool(over: Record<string, unknown> = {}) {
    const seen: { input?: unknown; context?: ToolContext } = {};
    let finish!: (value: unknown) => void;
    const work = new Promise<unknown>((resolve) => {
      finish = resolve;
    });
    const tool = defineTool({
      name: "research",
      description: "Research a question.",
      danger: "safe",
      inputSchema: z.object({ question: z.string(), carry_on: z.string().optional() }),
      describe: (input) => input.question,
      background: { always: true, taskId: (input) => input.carry_on, ...over },
      execute: (input, context) => {
        seen.input = input;
        seen.context = context;
        return work;
      },
    });
    return { tool, seen, finish };
  }

  function background(graceMs = 20) {
    const inbox = createInbox();
    const tasks = createTaskRegistry({
      dir: join(tmpdir(), "wraith-registry-tasks-never-written"),
      inbox,
      graceMs,
      newId: sequentialIds(),
    });
    return { inbox, tasks };
  }

  const ask = (extra: Record<string, unknown> = {}) => call("research", { question: "why", ...extra });

  test("is shown to the model as it was written: there is no flag to set", async () => {
    const { tool } = longTool();
    const { tasks } = background();
    const registry = await registryWith({ tools: [source("builtin", [tool])], tasks });
    const shown = registry.modelTools.research as { description: string; inputSchema: z.ZodObject };

    expect(Object.keys(shown.inputSchema.shape)).toEqual(["question", "carry_on"]);
    expect(shown.description).toBe("Research a question.");
  });

  test("every call is deferred, and the tool gets its input whole", async () => {
    const { tool, seen, finish } = longTool();
    const { inbox, tasks } = background();
    const registry = await registryWith({ tools: [source("builtin", [tool])], tasks });

    const outcome = await registry.execute(ask(), runContext);

    expect(outcome.output).toMatchObject({ status: "running", taskId: "task-1" });
    expect(seen.input).toEqual({ question: "why" });
    expect(seen.context?.task?.id).toBe("task-1");
    expect(inbox.take()).toMatchObject([{ state: "started", id: "task-1" }]);

    finish("because");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(inbox.take()).toMatchObject([{ state: "finished", id: "task-1", output: "because" }]);
  });

  // In the foreground such a call would hold its turn for minutes, with nothing saying why.
  test("a registry with no task registry refuses to be built with one", async () => {
    const { tool } = longTool();

    const failure = await registryWith({ tools: [source("builtin", [tool])] }).catch(
      (error: unknown) => error,
    );

    expect(isAgentError(failure) && failure.code).toBe("config/invalid");
    expect(isAgentError(failure) && failure.message).toContain("research");
  });

  test("a call that carries on earlier work runs under the id its tool names", async () => {
    const { tool } = longTool();
    const { inbox, tasks } = background();
    const registry = await registryWith({ tools: [source("builtin", [tool])], tasks });

    const outcome = await registry.execute(ask({ carry_on: "agent-7" }), runContext);

    expect(outcome.output).toMatchObject({ status: "running", taskId: "agent-7" });
    expect(inbox.take()).toMatchObject([{ state: "started", id: "agent-7" }]);
  });

  /**
   * Such a tool calls models of its own. A call that ends before it becomes a
   * task leaves no task record to say what that cost, so its outcome does.
   */
  test("what a call spent comes back with it when it ended in time", async () => {
    const { tool, seen, finish } = longTool();
    const { inbox, tasks } = background(5_000);
    const registry = await registryWith({ tools: [source("builtin", [tool])], tasks });

    const running = registry.execute(ask(), runContext);
    seen.context?.task?.spend({ inputTokens: 10, costMicros: 40 });
    finish("done");
    const outcome = await running;

    expect(outcome.output).toBe("done");
    expect(outcome.usage).toEqual({ inputTokens: 10, costMicros: 40 });
    expect(inbox.take()).toEqual([]);
  });

  test("and with its ending when it went to the background, never twice", async () => {
    const { tool, seen, finish } = longTool();
    const { inbox, tasks } = background();
    const registry = await registryWith({ tools: [source("builtin", [tool])], tasks });

    const running = registry.execute(ask(), runContext);
    seen.context?.task?.spend({ inputTokens: 10 });
    const outcome = await running;
    seen.context?.task?.spend({ inputTokens: 5 });
    finish("late");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(outcome.output).toMatchObject({ status: "running" });
    expect(outcome.usage).toBeUndefined();
    expect(inbox.take().at(-1)).toMatchObject({ state: "finished", usage: { inputTokens: 15 } });
  });

  test("a call that failed in time still cost what it had spent", async () => {
    let fail!: (error: unknown) => void;
    const seen: { context?: ToolContext } = {};
    const tool = defineTool({
      name: "research",
      description: "Research a question.",
      danger: "safe",
      inputSchema: z.object({ question: z.string() }),
      background: { always: true },
      execute: (_input, context) => {
        seen.context = context;
        return new Promise<never>((_, reject) => {
          fail = reject;
        });
      },
    });
    const { tasks } = background(5_000);
    const registry = await registryWith({ tools: [source("builtin", [tool])], tasks });

    const running = registry.execute(ask(), runContext);
    seen.context?.task?.spend({ outputTokens: 3 });
    fail(new AgentError("tool/failed", "the model refused"));
    const outcome = await running;

    expect(outcome.error?.code).toBe("tool/failed");
    expect(outcome.usage).toEqual({ outputTokens: 3 });
  });

  test("and is refused while that work is still running", async () => {
    const { tool } = longTool();
    const { tasks } = background();
    const registry = await registryWith({ tools: [source("builtin", [tool])], tasks });
    await registry.execute(ask({ carry_on: "agent-7" }), runContext);

    const second = await registry.execute({ ...ask({ carry_on: "agent-7" }), toolCallId: "c2" }, runContext);

    expect(second.error?.code).toBe("tool/task-running");
  });
});

describe("waiting for background work", () => {
  function background() {
    const inbox = createInbox();
    const tasks = createTaskRegistry({
      dir: join(tmpdir(), "wraith-registry-tasks-never-written"),
      inbox,
      graceMs: 20,
      newId: sequentialIds(),
    });
    return { inbox, tasks };
  }

  test("a registry with tasks lists a way to wait beside the way to stop", async () => {
    const { tasks } = background();
    const registry = await registryWith({ tasks });

    expect(
      registry.entries.filter((entry) => entry.sourceId === "tasks").map((entry) => entry.name),
    ).toEqual(["task_stop", "task_wait"]);
  });

  test("which can be hidden like any other tool", async () => {
    const { tasks } = background();
    const registry = await registryWith({ tasks, deny: ["task_wait"] });
    expect(Object.keys(registry.modelTools)).not.toContain("task_wait");
  });

  test("without tasks there is nothing to wait for, and no tool for it", async () => {
    const registry = await registryWith();
    expect(Object.keys(registry.modelTools)).not.toContain("task_wait");
  });

  // Beside a call still on its way to the background, it would find nothing running.
  test("a wait never runs beside other calls", async () => {
    const { tasks } = background();
    const registry = await registryWith({ tasks });
    expect(registry.preflight(call("task_wait", {}))).toBe("serial");
  });

  test("with nothing in the background it comes back at once and says so", async () => {
    const { tasks } = background();
    const registry = await registryWith({ tasks });

    const outcome = await registry.execute(call("task_wait", {}), runContext);

    expect(outcome.output).toMatchObject({ status: "idle" });
  });
});

/** An agent a tool starts gets the registry's own tools: fewer names, the same rules. */
describe("tools handed on to another agent", () => {
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  const deployTool = defineTool({
    name: "deploy",
    description: "Deploy to an environment.",
    danger: "safe",
    inputSchema: z.object({ environment: z.string() }),
    background: true,
    execute: () => new Promise<never>(() => {}),
  });

  /** The only way to a delegation is a tool's context, so a tool is run to get one. */
  async function handingOn(over: Partial<ToolRegistryOptions> = {}) {
    let given: ToolContext | undefined;
    const grab = defineTool({
      name: "grab",
      description: "Keeps the context it was given.",
      danger: "safe",
      inputSchema: z.object({}),
      execute: async (_input, context) => {
        given = context;
        return null;
      },
    });
    const registry = await registryWith({
      ...over,
      tools: [...(over.tools ?? [source("builtin", [noteTool, lookTool])]), source("host", [grab])],
    });
    await registry.execute(call("grab", {}), runContext);
    const delegate = given?.delegate;
    if (delegate === undefined) throw new Error("the registry handed out no delegate");
    return { registry, delegate };
  }

  function background() {
    const inbox = createInbox();
    const tasks = createTaskRegistry({
      dir: join(tmpdir(), "wraith-registry-tasks-never-written"),
      inbox,
      graceMs: 20,
      newId: sequentialIds(),
    });
    return { inbox, tasks };
  }

  test("with no list it is every tool; with one, only those; a denied name is out either way", async () => {
    const { delegate } = await handingOn();

    expect(Object.keys(delegate({}).tools.modelTools)).toEqual(["grab", "look", "note"]);
    expect(Object.keys(delegate({ allow: ["look"] }).tools.modelTools)).toEqual(["look"]);
    expect(Object.keys(delegate({ deny: ["grab", "note"] }).tools.modelTools)).toEqual(["look"]);
    expect(Object.keys(delegate({ allow: ["lo*", "note"], deny: ["note"] }).tools.modelTools)).toEqual(["look"]);
  });

  test("a name left out cannot be called, and the refusal names only what is there", async () => {
    const { delegate } = await handingOn();
    const { tools } = delegate({ allow: ["look"] });

    const outcome = await tools.execute(call("note"), runContext);

    expect(outcome.error?.code).toBe("tool/not-found");
    expect(outcome.error?.message).toContain("Available tools: look.");
  });

  test("what the host's configuration hides stays hidden", async () => {
    const { delegate } = await handingOn({ deny: ["note"] });
    expect(Object.keys(delegate({ allow: ["note", "look"] }).tools.modelTools)).toEqual(["look"]);
  });

  test("the policy is the registry's: a write is asked about there as it is here", async () => {
    const { seen, handler } = approvalHandler("denied");
    const { delegate } = await handingOn({ approval: handler });

    const outcome = await delegate({}).tools.execute(call("note"), runContext);

    expect(seen).toEqual(["note(src/a.ts)"]);
    expect(outcome.error?.code).toBe("tool/denied");
  });

  // The TUI keeps one card, whoever asks: two registries would have asked at once.
  test("its questions wait their turn behind the registry's own", async () => {
    let open = 0;
    let most = 0;
    const answers: (() => void)[] = [];
    const { registry, delegate } = await handingOn({
      approval: async () => {
        open += 1;
        most = Math.max(most, open);
        await new Promise<void>((resolve) => answers.push(resolve));
        open -= 1;
        return "approved";
      },
    });

    const mine = registry.execute({ ...call("note", { path: "a" }), toolCallId: "c1" }, runContext);
    const theirs = delegate({}).tools.execute({ ...call("note", { path: "b" }), toolCallId: "c2" }, runContext);

    await settle();
    expect(answers).toHaveLength(1);
    answers[0]?.();
    await settle();
    answers[1]?.();
    await Promise.all([mine, theirs]);

    expect(most).toBe(1);
  });

  test("given tasks, its deferred calls are announced to its own inbox, never the registry's", async () => {
    const { inbox, tasks } = background();
    const theirs = createInbox();
    const { delegate } = await handingOn({ tools: [source("builtin", [deployTool, lookTool])], tasks });

    const handed = delegate({ tasks: { id: "agent-7", inbox: theirs } });
    const outcome = await handed.tools.execute(
      call("deploy", { environment: "staging", run_in_background: true }),
      runContext,
    );

    expect(outcome.output).toMatchObject({ status: "running" });
    expect(theirs.take()).toMatchObject([{ state: "started", toolName: "deploy" }]);
    expect(inbox.take()).toEqual([]);
    expect(handed.tasks?.list().map((task) => task.status)).toEqual(["running"]);
    // On the host's list too, so a person sees what the other agent left running.
    expect(tasks.list()).toMatchObject([{ status: "running", owner: "agent-7" }]);
  });

  test("the task tools follow the tasks, not the list of names", async () => {
    const { tasks } = background();
    const { delegate } = await handingOn({ tools: [source("builtin", [deployTool, lookTool])], tasks });

    const handed = delegate({ allow: ["deploy"], tasks: { id: "agent-7", inbox: createInbox() } });

    expect(Object.keys(handed.tools.modelTools)).toEqual(["deploy", "task_stop", "task_wait"]);
    expect(Object.keys(delegate({ allow: ["deploy"], deny: ["task_wait"], tasks: { id: "agent-8", inbox: createInbox() } }).tools.modelTools)).toEqual(["deploy", "task_stop"]);
  });

  test("with nothing that can be deferred it gets no tasks at all", async () => {
    const { tasks } = background();
    const { delegate } = await handingOn({ tools: [source("builtin", [deployTool, lookTool])], tasks });

    const handed = delegate({ allow: ["look"], tasks: { id: "agent-7", inbox: createInbox() } });

    expect(handed.tasks).toBeUndefined();
    expect(Object.keys(handed.tools.modelTools)).toEqual(["look"]);
  });

  test("without tasks its calls cannot be deferred, and it is offered no flag", async () => {
    const { tasks } = background();
    const { delegate } = await handingOn({ tools: [source("builtin", [deployTool, lookTool])], tasks });

    const { tools } = delegate({ allow: ["deploy"] });
    const shown = tools.modelTools.deploy as { inputSchema: z.ZodObject };

    expect(Object.keys(shown.inputSchema.shape)).toEqual(["environment"]);
    expect(Object.keys(tools.modelTools)).toEqual(["deploy"]);
  });
});

describe("tools kept off the list", () => {
  const searchTool = defineTool({
    name: "docs__search",
    description: "Search the product documentation.",
    danger: "exec",
    parallel: true,
    inputSchema: z.object({ query: z.string() }),
    describe: (input) => input.query,
    execute: async (input) => `found ${input.query}`,
  });

  const issueTool: AgentTool = {
    ...defineTool({
      name: "github__create_issue",
      description: "Open an issue.",
      danger: "exec",
      inputSchema: z.record(z.string(), z.unknown()),
      execute: async (input) => ({ opened: input }),
    }),
    parameters: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
  };

  function onDemand(tools: () => AgentTool[]): ToolSource {
    return { id: "mcp", namespace: "mcp", onDemand: true, list: async () => tools() };
  }

  const viaCallTool = (name: string, args: unknown) => ({
    toolCallId: "c1",
    toolName: "call_tool",
    input: { name, arguments: args },
  });

  async function withOnDemand(
    tools: () => AgentTool[] = () => [searchTool, issueTool],
    over: Partial<ToolRegistryOptions> = {},
    permissions: Partial<PermissionPolicyConfig> = {},
  ) {
    return registryWith(
      { tools: [source("builtin", [noteTool, lookTool]), onDemand(tools)], ...over },
      permissions,
    );
  }

  /** A tool's context is the only way to a delegation, so a tool is run to get one. */
  async function delegateOf(registry: Awaited<ReturnType<typeof withOnDemand>>, name: string) {
    await registry.execute(call(name, {}), {
      ...runContext,
      signal: new AbortController().signal,
    });
  }

  function grabbing() {
    const held: { context?: ToolContext } = {};
    const grab = defineTool({
      name: "grab",
      description: "Keeps the context it was given.",
      danger: "safe",
      inputSchema: z.object({}),
      execute: async (_input, context) => {
        held.context = context;
        return null;
      },
    });
    return { held, grab };
  }

  // `call_tool` reaches listed names too, so a narrower agent must not find the wider list behind it.
  test("handed on, `call_tool` reaches only what the other agent was given", async () => {
    const { held, grab } = grabbing();
    const registry = await registryWith({
      tools: [source("builtin", [noteTool, lookTool, grab]), onDemand(() => [searchTool, issueTool])],
      approval: async () => "approved",
    });
    await delegateOf(registry, "grab");
    const handed = held.context?.delegate?.({ allow: ["look", "call_tool", "mcp__docs__*"] });

    const listed = await handed?.tools.execute(viaCallTool("note", { path: "a" }), runContext);
    const hidden = await handed?.tools.execute(viaCallTool("mcp__github__create_issue", {}), runContext);
    const given = await handed?.tools.execute(viaCallTool("mcp__docs__search", { query: "x" }), runContext);

    expect(listed?.error?.code).toBe("tool/not-found");
    expect(hidden?.error?.code).toBe("tool/not-found");
    expect(given?.output).toBe("found x");
    expect(await handed?.tools.onDemandTools?.()).toEqual(["mcp__docs__search"]);
  });

  test("handed on without `call_tool`, nothing on demand is announced to that agent", async () => {
    const { held, grab } = grabbing();
    const registry = await registryWith({
      tools: [source("builtin", [lookTool, grab]), onDemand(() => [searchTool])],
    });
    await delegateOf(registry, "grab");

    const handed = held.context?.delegate?.({ allow: ["look"] });

    expect(Object.keys(handed?.tools.modelTools ?? {})).toEqual(["look"]);
    expect(handed?.tools.onDemandTools).toBeUndefined();
  });

  test("put two tools on the list, and none of their own", async () => {
    const registry = await withOnDemand();

    expect(Object.keys(registry.modelTools).sort()).toEqual(["call_tool", "look", "note", "search_tools"]);
    expect(registry.onDemandEntries().map((entry) => entry.name)).toEqual([
      "mcp__docs__search",
      "mcp__github__create_issue",
    ]);
    expect(await registry.onDemandTools?.()).toEqual(["mcp__docs__search", "mcp__github__create_issue"]);
  });

  test("without such a source the list and the runner are as before", async () => {
    const registry = await registryWith();

    expect(Object.keys(registry.modelTools).sort()).toEqual(["look", "note"]);
    expect(registry.onDemandTools).toBeUndefined();
  });

  test("search_tools finds by exact names and by words, with the parameters", async () => {
    const registry = await withOnDemand();

    const exact = await registry.execute(
      call("search_tools", { query: "select:mcp__github__create_issue,mcp__nope" }),
      runContext,
    );
    expect(exact.output).toMatchObject({
      tools: [{ name: "mcp__github__create_issue", parameters: { required: ["title"] } }],
      missing: ["mcp__nope"],
    });

    const words = await registry.execute(call("search_tools", { query: "documentation" }), runContext);
    const found = (words.output as { tools: { name: string; parameters: unknown }[] }).tools;
    expect(found.map((tool) => tool.name)).toEqual(["mcp__docs__search"]);
    expect(found[0]?.parameters).toMatchObject({ properties: { query: { type: "string" } } });
  });

  test("call_tool runs the tool it names, and is asked about under that name", async () => {
    const requests: ApprovalRequest[] = [];
    const registry = await withOnDemand(undefined, {
      approval: async (request) => {
        requests.push(request);
        return "approved";
      },
    });

    const outcome = await registry.execute(viaCallTool("mcp__docs__search", { query: "bun" }), runContext);

    expect(outcome.toolName).toBe("call_tool");
    expect(outcome.output).toBe("found bun");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      toolName: "mcp__docs__search",
      input: { query: "bun" },
      summary: "mcp__docs__search(bun)",
    });
  });

  test("a rule written for the inner name decides", async () => {
    const approval = approvalHandler("denied");
    const registry = await withOnDemand(undefined, { approval: approval.handler }, {
      rules: [{ tool: "mcp__docs__*", decision: "allow" }],
    });

    const outcome = await registry.execute(viaCallTool("mcp__docs__search", { query: "x" }), runContext);

    expect(approval.seen).toEqual([]);
    expect(outcome.output).toBe("found x");
  });

  test("preflight judges the tool inside", async () => {
    const registry = await withOnDemand(undefined, {}, {
      rules: [{ tool: "mcp__*", decision: "allow" }],
    });

    expect(registry.preflight(viaCallTool("mcp__docs__search", { query: "x" }))).toBe("parallel");
    expect(registry.preflight(viaCallTool("mcp__github__create_issue", { title: "x" }))).toBe("serial");
  });

  test("an unknown name tells the model where names come from", async () => {
    const registry = await withOnDemand();

    const outcome = await registry.execute(viaCallTool("mcp__nope", {}), runContext);

    expect(outcome.error?.code).toBe("tool/not-found");
    expect(outcome.error?.message).toContain("search_tools");
  });

  test("call_tool does not name itself", async () => {
    const registry = await withOnDemand();

    const outcome = await registry.execute(viaCallTool("call_tool", { name: "look" }), runContext);

    expect(outcome.error?.code).toBe("tool/not-found");
  });

  test("a tool that appears later is reachable once the catalog is asked again", async () => {
    let tools: AgentTool[] = [];
    const registry = await withOnDemand(() => tools, {}, { mode: "yolo" });
    tools = [searchTool];

    expect(await registry.onDemandTools?.()).toEqual(["mcp__docs__search"]);
    const outcome = await registry.execute(viaCallTool("mcp__docs__search", { query: "x" }), runContext);
    expect(outcome.output).toBe("found x");
  });

  test("a source that fails to list keeps what it listed last", async () => {
    let failing = false;
    const registry = await withOnDemand(() => {
      if (failing) throw new Error("server went away");
      return [searchTool];
    });
    failing = true;

    expect(await registry.onDemandTools?.()).toEqual(["mcp__docs__search"]);
  });

  test("a name taken by a listed tool is skipped, not thrown", async () => {
    const shadow = defineTool({
      name: "look",
      description: "Another look.",
      danger: "read",
      inputSchema: z.object({}),
      execute: async () => "x",
    });
    const registry = await registryWith({
      tools: [source("builtin", [lookTool]), { id: "extra", onDemand: true, list: async () => [shadow, searchTool] }],
    });

    expect(registry.onDemandEntries().map((entry) => entry.name)).toEqual(["docs__search"]);
  });

  test("the tools config hides an on-demand tool as it hides any other", async () => {
    const registry = await withOnDemand(undefined, { deny: ["mcp__github__*"] });

    expect(registry.onDemandEntries().map((entry) => entry.name)).toEqual(["mcp__docs__search"]);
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
