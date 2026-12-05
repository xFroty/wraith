import type { ZodType } from "zod";
import type { Attachment } from "../agent/attachments";
import type { ToolRunner } from "../agent/tools";
import { AgentError } from "../errors";
import type { Usage } from "../events/types";
import type { Logger } from "../logger";
import type { ExtraRoot } from "../paths";
import type { FileEdit } from "./change";
import type { TaskInbox, TaskRegistry } from "./tasks";

/**
 * What a tool is, and what it has to tell the permission policy about itself.
 *
 * `execute` is called by us, never by the SDK. Only `{ description,
 * inputSchema }` goes to the model (`to-model.ts`).
 *
 * The tool declares what it does (`danger`) and what it touches (`resources`);
 * the policy decides, and the UI asks.
 */

/**
 * The config schema builds its enum from this list, so a level added here
 * cannot go missing from `permissions.classifier.decides`.
 */
export const DANGER_LEVELS = ["safe", "read", "write", "exec", "network"] as const;

export type DangerLevel = (typeof DANGER_LEVELS)[number];

/** What one invocation would actually touch. Paths may be relative to cwd. */
export interface ResourceClaim {
  paths?: readonly string[];
  /** Full command line, for shell tools. */
  command?: string;
  url?: string;
}

export interface ToolContext {
  cwd: string;
  signal: AbortSignal;
  logger: Logger;
  sessionId: string;
  runId: string;
  /**
   * What a write did, for the screen alone. The model never sees it: a diff in
   * `output` would put the file into the context on every edit.
   */
  showChange(edit: FileEdit): void;
  /**
   * An image for the model, beside `output`. The core decides how each vendor
   * gets it, and tells a model that takes no images that one was left out.
   */
  attach(image: Attachment): void;
  /** Directories outside the workspace the file tools may use; absent means none. */
  roots?: readonly ExtraRoot[];
  /** Where a result too big to return is kept; absent means it is cut in place. */
  resultsDir?: string;
  /** Present when this call may outlive its turn; `signal` is then the task's. */
  task?: ToolTask;
  /**
   * The runner's own tools for an agent this call starts: the same policy, the
   * same questions asked one at a time, fewer names. Absent from a runner that
   * cannot hand its tools on.
   */
  delegate?(options: DelegateOptions): Delegation;
}

/** What a tool sees of the task its call may become. */
export interface ToolTask {
  readonly id: string;
  /** True once the call has left the foreground. */
  readonly background: boolean;
  /** Appends to the task's log. A no-op for a task without one. */
  write(chunk: string | Uint8Array): void;
  /**
   * Adds to what this call cost in model calls of its own, as a tool that runs
   * an agent does. It reaches the session's bill whichever way the call ends.
   */
  spend(usage: Usage): void;
}

/** How a tool that may be deferred wants that done. */
export interface BackgroundSpec<TInput> {
  /** The tool streams output through `context.task.write`, so the task gets a log file. */
  log?: boolean;
  /** How long a foreground call may run before it is moved to the background. Absent: never moved. */
  moveAfterMs?: (input: TInput) => number;
  /**
   * Every call is deferred and the model is offered no flag: work that takes
   * minutes by nature, such as a sub-agent. Such a tool needs a host with a
   * task registry, and a registry without one refuses to be built.
   */
  always?: true;
  /**
   * The id this call's task takes, for a call that continues work an earlier
   * task began. Absent, or answering `undefined`: a fresh one.
   */
  taskId?: (input: TInput) => string | undefined;
  /**
   * How a person sees this call's task named, for a call that continues one:
   * the earlier task's name, not this call's. Absent, or answering
   * `undefined`: the call's own line. May look the name up, so may be async.
   */
  label?: (input: TInput, context: TaskLabelContext) => string | undefined | Promise<string | undefined>;
}

/** What a `label` knows of the call beside its input. */
export interface TaskLabelContext {
  /** The session the call runs in, so a name read from storage can be checked as this session's. */
  sessionId: string;
}

/** Which of a runner's tools somebody else may use. Names are globs; deny wins. */
export interface DelegateOptions {
  /** Absent: every tool the runner lists. */
  allow?: readonly string[];
  deny?: readonly string[];
  /**
   * Gives the other side background tasks of its own, kept under this id and
   * announced to this inbox. Absent: its calls cannot be deferred.
   */
  tasks?: { id: string; inbox: TaskInbox };
}

export interface Delegation {
  tools: ToolRunner;
  /** Absent when no tasks were asked for, or none of the tools can be deferred. */
  tasks?: TaskRegistry;
}

export interface AgentToolDefinition<TInput, TOutput> {
  name: string;
  /** Read by the model, so: English, imperative, specific about limits. */
  description: string;
  inputSchema: ZodType<TInput>;
  danger: DangerLevel;
  /**
   * Calls may overlap with other calls, this tool's own included, once nobody
   * has to be asked about them. Absent: true for `safe` and `read` only.
   */
  parallel?: boolean;
  resources?: (input: TInput) => ResourceClaim;
  /**
   * The call's arguments in one line, without the tool's own name: the caller
   * adds the name and the parentheses, so a name here comes out twice.
   * `src/app.ts`, never `read_file src/app.ts`.
   *
   * Only the tool can write this: `write_file` shows its path and never its
   * `content`, which keeps secrets and file text out of events.
   *
   * Absent: the line is built from `resources()`, which most tools declare
   * anyway.
   */
  describe?: (input: TInput) => string;
  /**
   * What came back, in one line. Absent leaves the front end to summarise it.
   *
   * Write it after `execute`, not before. The output type is inferred from
   * `execute`, and TypeScript resolves these two function properties in the
   * order they appear: put this one first and `output` is `unknown`. `NoInfer`
   * keeps this parameter out of that inference, so a wrong order is an error
   * here rather than `unknown` everywhere.
   */
  describeResult?: (output: NoInfer<TOutput>) => string;
  /**
   * What the call would change, computed without writing, so an approval
   * prompt can show a diff before anybody says yes. Returning `undefined`
   * leaves the prompt without one and never stops the call.
   */
  preview?: (input: TInput, context: ToolContext) => Promise<FileEdit | undefined>;
  /**
   * The call may be deferred: its result then arrives later, as a notice. A
   * permission, not an order — only a host with a task registry offers it, and
   * `execute` stays an ordinary function either way.
   */
  background?: true | BackgroundSpec<TInput>;
  execute: (input: TInput, context: ToolContext) => Promise<TOutput>;
}

/**
 * A tool with its input type erased, which is what the registry stores. The
 * generic types apply only at the call site, where `defineTool` checks
 * `execute` against the schema.
 */
export interface AgentTool {
  readonly name: string;
  readonly description: string;
  readonly danger: DangerLevel;
  /** Absent: decided by `danger`. */
  readonly parallel?: boolean;
  /** Zod schema; the SDK turns it into JSON Schema for the model. */
  readonly inputSchema: ZodType;
  /**
   * The input schema as JSON Schema, for a tool that came with one, such as an
   * MCP tool. `search_tools` shows it; absent, it is derived from `inputSchema`.
   */
  readonly parameters?: Record<string, unknown>;
  /** Re-validates model input, because an MCP or hand-built host may not have. */
  parseInput(input: unknown): unknown;
  resources(input: unknown): ResourceClaim;
  describe(input: unknown): string;
  describeResult(output: unknown): string | undefined;
  preview(input: unknown, context: ToolContext): Promise<FileEdit | undefined>;
  /** Present when the tool allowed deferring its calls. */
  readonly background?: {
    log: boolean;
    always: boolean;
    moveAfterMs?(input: unknown): number;
    taskId?(input: unknown): string | undefined;
    label?(input: unknown, context: TaskLabelContext): string | undefined | Promise<string | undefined>;
  };
  execute(input: unknown, context: ToolContext): Promise<unknown>;
}

export function defineTool<TInput, TOutput>(
  definition: AgentToolDefinition<TInput, TOutput>,
): AgentTool {
  const parseInput = (input: unknown): TInput => {
    const parsed = definition.inputSchema.safeParse(input);
    if (!parsed.success) {
      throw new AgentError(
        "tool/invalid-input",
        `Invalid input for ${definition.name}: ${describeIssues(parsed.error)}`,
        { details: { toolName: definition.name } },
      );
    }
    return parsed.data;
  };

  const resources = (input: unknown): ResourceClaim =>
    definition.resources?.(parseInput(input)) ?? {};

  const spec = definition.background === true ? {} : definition.background;
  const moveAfterMs = spec?.moveAfterMs;
  const taskId = spec?.taskId;
  const label = spec?.label;
  const background =
    spec === undefined
      ? undefined
      : {
          log: spec.log === true,
          always: spec.always === true,
          ...(moveAfterMs === undefined
            ? {}
            : { moveAfterMs: (input: unknown) => moveAfterMs(parseInput(input)) }),
          ...(taskId === undefined ? {} : { taskId: (input: unknown) => taskId(parseInput(input)) }),
          ...(label === undefined ? {} : { label: (input: unknown, context: TaskLabelContext) => label(parseInput(input), context) }),
        };

  return {
    name: definition.name,
    description: definition.description,
    danger: definition.danger,
    ...(definition.parallel === undefined ? {} : { parallel: definition.parallel }),
    inputSchema: definition.inputSchema as ZodType,
    parseInput,
    resources,
    describe: (input) => definition.describe?.(parseInput(input)) ?? claimed(resources(input)),
    describeResult: (output) => definition.describeResult?.(output as TOutput),
    preview: async (input, context) => definition.preview?.(parseInput(input), context),
    ...(background === undefined ? {} : { background }),
    execute: (input, context) => definition.execute(parseInput(input), context),
  };
}

/**
 * What a tool told the permission policy, reused as words.
 *
 * A tool that declares nothing gets an empty line rather than its own name:
 * the name is added by the caller.
 */
function claimed(claim: ResourceClaim): string {
  return claim.command ?? claim.url ?? claim.paths?.join(", ") ?? "";
}

function describeIssues(error: { issues: readonly { path: PropertyKey[]; message: string }[] }): string {
  return error.issues
    .map((issue) => {
      const where = issue.path.map(String).join(".");
      return where === "" ? issue.message : `${where}: ${issue.message}`;
    })
    .join("; ");
}
