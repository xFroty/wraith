import type { ZodType } from "zod";
import { AgentError } from "../errors";
import type { Logger } from "../logger";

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
}

export interface AgentToolDefinition<TInput, TOutput> {
  name: string;
  /** Read by the model, so: English, imperative, specific about limits. */
  description: string;
  inputSchema: ZodType<TInput>;
  danger: DangerLevel;
  resources?: (input: TInput) => ResourceClaim;
  /** One line for the approval prompt. */
  summarize?: (input: TInput) => string;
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
  summarize(input: unknown): string;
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
    summarize: (input) =>
      definition.summarize?.(parseInput(input)) ??
      defaultSummary(definition.name, resources(input)),
    execute: (input, context) => definition.execute(parseInput(input), context),
  };
}

/** Enough for a human to say yes or no without reading the raw arguments. */
function defaultSummary(name: string, claim: ResourceClaim): string {
  const subject = claim.command ?? claim.url ?? claim.paths?.join(", ") ?? "";
  return subject === "" ? name : `${name} ${subject}`;
}

function describeIssues(error: { issues: readonly { path: PropertyKey[]; message: string }[] }): string {
  return error.issues
    .map((issue) => {
      const where = issue.path.map(String).join(".");
      return where === "" ? issue.message : `${where}: ${issue.message}`;
    })
    .join("; ");
}
