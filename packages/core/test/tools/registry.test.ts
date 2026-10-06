import { describe, expect, test } from "bun:test";
import { sequentialIds } from "@wraith-ai/testing";
import { z } from "zod";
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

  /**
   * The handler has to be able to tell "somebody wrote that a person decides
   * this" from the policy's own default, or a model answers both (§5.13).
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
  /** §5.18 — the registry is the only way a host's roots reach a tool. */
  test("the roots a host opened travel in the tool's context", async () => {
    const telling = defineTool({
      name: "telling",
      description: "Reports the roots it was given.",
      danger: "read",
      inputSchema: z.object({}),
      execute: async (_input, context) => ({ roots: context.roots ?? "none" }),
    });
    const roots = [{ path: "/tmp/scratch", access: "write" as const }];
    const sources = [source("builtin", [telling])];

    const opened = await registryWith({ sources, roots });
    expect((await opened.execute(call("telling", {}), runContext)).output).toEqual({ roots });

    const closed = await registryWith({ sources });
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
    const sources = [source("builtin", [telling])];
    const resultsDir = "/data/session-1/tool-results";

    const keeping = await registryWith({
      sources,
      roots: [{ path: resultsDir, access: "read" }],
      resultsDir,
    });
    expect((await keeping.execute(call("telling", {}), runContext)).output).toEqual({ resultsDir });

    const cutting = await registryWith({ sources });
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

  test("a tool that ignores its signal still lets a cancelled run go", async () => {
    const hanging = defineTool({
      name: "hanging",
      description: "Never returns.",
      danger: "read",
      inputSchema: z.object({}),
      execute: () => new Promise(() => {}),
    });

    const controller = new AbortController();
    const registry = await registryWith({ sources: [source("builtin", [hanging])] });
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

/**
 * A diff is for the screen: it travels beside `output` in the outcome and the
 * approval request, cut to what changed, and never inside `output` (§8.1).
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
      sources: [source("builtin", [editTool])],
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
      sources: [source("builtin", [editTool])],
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
      sources: [source("builtin", [brittle])],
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
    // meant in order (§5.4.2).
    const registry = await registryWith({}, { mode: "yolo" });
    expect(registry.preflight(call("note"))).toBe("serial");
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
      sources: [source("builtin", [counted, noteTool])],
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

describe("error codes", () => {
  test("are all AgentError codes, never raw strings", async () => {
    const registry = await registryWith();
    const outcome = await registry.execute(call("nope"), runContext);
    expect(isAgentError(new AgentError("tool/not-found", "x"))).toBe(true);
    expect(outcome.error?.code.startsWith("tool/")).toBe(true);
  });
});
