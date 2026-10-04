import type { ZodType } from "zod";
import { AgentError } from "../errors";
import type { Logger } from "../logger";
import type { ExtraRoot } from "../paths";
import type { FileEdit } from "./change";

/**
 * What a tool is, and what it has to tell the permission policy about itself.
 *
 * `execute` is called by us, never by the SDK — only `{ description,
 * inputSchema }` is handed to the model (`to-model.ts`). That makes a tool an
 * ordinary async function: testable with no model, no mocks and no SDK.
 *
 * The split of responsibility (§5.6): the tool declares what it does (`danger`)
 * and what it touches (`resources`), the policy decides, the UI asks.
 */

/**
 * One list, in one place. The config schema builds its enum from this, so a
 * level added here cannot go missing from `permissions.classifier.decides` —
 * two hand-kept copies of the same set eventually disagree, which is how the
 * cache counters once vanished between the loop and the log (§5.12).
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
   * What a write actually did, for the screen alone (§8.1). The model never
   * sees it: `output` is its answer, and a diff there would put the file into
   * the context on every edit.
   */
  showChange(edit: FileEdit): void;
  /** Directories outside the workspace the file tools may use; absent means none (§5.18). */
  roots?: readonly ExtraRoot[];
  /** Where a result too big to return is kept; absent means it is cut in place (§5.18). */
  resultsDir?: string;
}

export interface AgentToolDefinition<TInput, TOutput> {
  name: string;
  /** Read by the model, so: English, imperative, specific about limits. */
  description: string;
  inputSchema: ZodType<TInput>;
  danger: DangerLevel;
  resources?: (input: TInput) => ResourceClaim;
  /**
   * The call's arguments in one line — **without the tool's own name**.
   *
   * `src/app.ts`, never `read_file src/app.ts`: the name and the parentheses
   * belong to whoever draws the line (§8.1), so a name repeated here comes out
   * twice. Only the tool can write this, because only the tool knows that
   * `write_file` shows a path and never its `content` — which is also the rule
   * that keeps secrets and 4 KB of file out of an event (§9).
   *
   * Absent is fine: the line is then built from `resources()`, which most tools
   * declare anyway for the permission policy.
   */
  describe?: (input: TInput) => string;
  /**
   * What came back, in one line. Absent leaves the front end to summarise it.
   *
   * **Write it after `execute`, not before.** The output type is inferred from
   * `execute`, and TypeScript resolves these two function properties in the
   * order they appear — put this one first and `output` is `unknown`. `NoInfer`
   * keeps this parameter from becoming a second source of that inference, which
   * would make `unknown` the answer everywhere rather than an error here.
   */
  describeResult?: (output: NoInfer<TOutput>) => string;
  /**
   * What the call *would* change, computed without writing, so an approval
   * prompt can show a diff before anybody says yes (§8.1). Answering nothing
   * leaves the prompt without one; it never stops the call.
   */
  preview?: (input: TInput, context: ToolContext) => Promise<FileEdit | undefined>;
  execute: (input: TInput, context: ToolContext) => Promise<TOutput>;
}

/**
 * A tool with its input type erased, which is what the registry stores. The
 * generic shape survives only as long as it is useful — at the call site, where
 * `defineTool` type-checks `execute` against the schema.
 */
export interface AgentTool {
  readonly name: string;
  readonly description: string;
  readonly danger: DangerLevel;
  /** Zod schema; the SDK turns it into JSON Schema for the model. */
  readonly inputSchema: ZodType;
  /** Re-validates model input, because an MCP or hand-built host may not have. */
  parseInput(input: unknown): unknown;
  resources(input: unknown): ResourceClaim;
  describe(input: unknown): string;
  describeResult(output: unknown): string | undefined;
  preview(input: unknown, context: ToolContext): Promise<FileEdit | undefined>;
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

  return {
    name: definition.name,
    description: definition.description,
    danger: definition.danger,
    inputSchema: definition.inputSchema as ZodType,
    parseInput,
    resources,
    describe: (input) => definition.describe?.(parseInput(input)) ?? claimed(resources(input)),
    describeResult: (output) => definition.describeResult?.(output as TOutput),
    preview: async (input, context) => definition.preview?.(parseInput(input), context),
    execute: (input, context) => definition.execute(parseInput(input), context),
  };
}

/**
 * What a tool told the permission policy, reused as words.
 *
 * A tool that declares nothing gets an empty line rather than its own name:
 * the name is added by the caller, and `glob(glob)` is worse than `glob()`.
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
