import type { ToolCall, ToolOutcome, ToolRunner, SerializedError } from "@wraith-ai/core";
import { tool } from "ai";
import { z } from "zod";

/**
 * A tool runner for tests, built the way the real registry builds one: the
 * definitions handed to the model carry a schema but **no execute function**,
 * so the SDK validates arguments and returns the call to the loop.
 *
 * Hand-rolled placeholder objects will not do — the SDK really does inspect
 * the schema.
 */

export interface StubToolRunner extends ToolRunner {
  /** Calls the loop asked this runner to execute, in order. */
  readonly seen: ToolCall[];
}

export interface StubToolOptions {
  /** Tool names exposed to the model. Defaults to a single `read_file`. */
  names?: readonly string[];
  /** What a successful execution returns. */
  output?: unknown;
  /** When set, every execution fails with this instead. */
  error?: SerializedError;
}

export function stubToolRunner(options: StubToolOptions = {}): StubToolRunner {
  const names = options.names ?? ["read_file"];
  const seen: ToolCall[] = [];

  const modelTools: Record<string, unknown> = {};
  for (const name of names) {
    modelTools[name] = tool({
      description: `Test tool ${name}`,
      inputSchema: z.record(z.string(), z.unknown()),
    });
  }

  return {
    seen,
    modelTools,
    execute: async (call): Promise<ToolOutcome> => {
      seen.push(call);
      return options.error === undefined
        ? { toolCallId: call.toolCallId, toolName: call.toolName, output: options.output ?? "ok" }
        : { toolCallId: call.toolCallId, toolName: call.toolName, error: options.error };
    },
  };
}
